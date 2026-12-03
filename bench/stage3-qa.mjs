import assert from 'node:assert/strict';
import {emptyUsage} from './models.mjs';
import {sha256} from './files.mjs';
import {answerMessages, judgeMessages, judgeVerdict, evaluateAnswer} from './scoring.mjs';
import {isRefusal, protocol} from './stage3-protocol.mjs';
import {recheckThreshold} from '../src/core/abstention-threshold.mjs';

export async function evaluateQA(rows, arms, models, cache, {grade = true, retryAt = recheckThreshold} = {}) {
    const inflight = new Map();
    async function infer(phase, messages, usage) {
        const {requestedModel,digest,requestParams,url} = models.metadata[phase];
        const identity = digest ?? [requestedModel,url];
        const key = sha256(JSON.stringify([phase,identity,requestParams,messages]));
        const hit = await cache.transaction('readonly', tx=>tx.get('qa',phase,key));
        if (hit) return hit;
        if (inflight.has(key)) return inflight.get(key);
        const req = (async () => {
            const response = await models[phase](messages,usage);
            assert.ok(response.text.length, 'Empty ' + phase + ' reply');
            if (phase === 'judge') assert.notEqual(judgeVerdict(response.text),null,'Invalid judge verdict ' + response.text);
            await cache.transaction('readwrite',tx=>tx.put('qa',phase,key,response));
            return response;
        })();
        inflight.set(key,req);
        try { return await req; } finally { inflight.delete(key); }
    }
    const jobs = rows.flatMap(row => arms.filter(arm=>row.methods[arm]?.qa !== false && row.methods[arm]).map(arm=>[row,arm]));
    for (const phase of grade ? ['answer','judge'] : ['answer']) {
        let cursor = 0, done = 0;
        const workers = Array.from({length:protocol.workers},async()=>{
            while(cursor<jobs.length) {
                const [row,arm] = jobs[cursor++], t = row.methods[arm];
                const usage = t[phase+'Usage'] = emptyUsage();
                if (phase === 'answer') {
                    if (arm === 'S3-C' && t.gate.shouldAbstain) {
                        t.answer = {text:/\p{Script=Han}/u.test(row.question)?'信息不足。':'Not enough information.', finishReason:'gate'};
                    } else {
                        const messages = answerMessages(row,t);
                        if (t.reflection) messages[0] = {...messages[0],content:messages[0].content+
                            ' Interpret paraphrases and first-person statements in their speaker context. For a likelihood question, give a supported inference and the fact that supports it. For relative dates preserve the event interval. Combine complementary sessions for lists and counts. Separate the actor from someone reacting to the event.'};
                        if (arm !== 'Recheck') t.answer = await infer('answer',messages,usage);
                        if (arm === 'Recheck' || arm === 'S3-C' && t.gate.confidence>=retryAt && isRefusal(t.answer.text)) {
                            t.initialRefusal = t.answer?.text;
                            messages[0] = {...messages[0],content:messages[0].content+
                                ' Re-read the highest relevance sources. Answer directly when a paraphrase, personal habit, dated phrase or supported inference supplies what was asked. If only another person matches the premise or a required fact is missing, say that information is insufficient.'};
                            t.answer = await infer('answer',messages,usage);
                        }
                    }
                } else {
                    t.judge = await infer('judge',judgeMessages(row,t.answer.text),usage);
                    t.judged = judgeVerdict(t.judge.text);
                    t.failure = evaluateAnswer(row,t);
                }
                if (++done%100 === 0 || done === jobs.length) console.error(new Date().toISOString(),phase,done+'/'+jobs.length);
            }
        });
        const outcomes = await Promise.allSettled(workers);
        const error = outcomes.find(s=>s.status==='rejected');
        if(error) throw error.reason;
    }
}
