type Call<State> = {
    name: string;
    start: number;
    end: number;
    observed: unknown;
    apply(state: State): State | null;
};

export function recordHistory<State>() {
    let clock = 0;
    const calls: Call<State>[] = [];
    async function run<T>(name: string, invoke: () => Promise<T>, transition: (state: State, result: T) => State | null) {
        const start = ++clock;
        const observed = await invoke();
        calls.push({ name, start, end: ++clock, observed, apply: state => transition(state, observed) });
        return observed;
    }
    function witness(initial: State) {
        const search = (state: State, pending: Call<State>[]): string[] | null => {
            if (!pending.length) return [];
            for (const call of pending) {
                if (pending.some(earlier => earlier.end < call.start)) continue;
                const next = call.apply(state);
                if (next === null) continue;
                const suffix = search(next, pending.filter(item => item !== call));
                if (suffix) return [call.name, ...suffix];
            }
            return null;
        };
        return search(initial, calls);
    }
    function verify(initial: State) {
        const order = witness(initial);
        if (!order) throw new Error('Nessun ordine sequenziale compatibile: ' + JSON.stringify(calls));
        return order;
    }
    return { run, witness, verify };
}
