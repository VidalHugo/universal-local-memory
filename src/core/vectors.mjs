// Raw events and generated keys both have one part in RetrievalIndex.
export const vectorSpanKey = (id, index) => JSON.stringify([id, 0, index]);

export function packVector(vector) {
    if (!vector?.length) throw new Error('Empty embedding');
    let peak = 0;
    for (const value of vector) {
        if (!Number.isFinite(value)) throw new Error('Invalid embedding');
        peak = Math.max(peak, Math.abs(value));
    }
    if (!peak) throw new Error('Zero embedding');
    const values = Int8Array.from(vector, value => Math.round(value / peak * 127));
    const squared = values.reduce((sum, value) => sum + value * value, 0);
    return {values, norm: Math.sqrt(squared)};
}

export function cosine(left, right) {
    if (left.values.length !== right.values.length) throw new Error('Encoder dimensions changed for the same id');
    let dot = 0;
    for (let i = 0; i < left.values.length; i++) dot += left.values[i] * right.values[i];
    return dot / (left.norm * right.norm);
}
