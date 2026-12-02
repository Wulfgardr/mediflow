import type { SessionKeyWrapping } from './client-security-session';
import { TAB_GRANT_LIFETIME_MS, TAB_REQUEST_ID } from './web-session-proof-header';

export type SharedTabKey<T> = { key: CryptoKey; user: T; wrapping: SessionKeyWrapping | null };
type SignalPacket =
    | { type: 'request-delivery'; requestId: string; recipient: string }
    | { type: 'offered'; requestId: string }
    | { type: 'retired'; binding: string };
type Channel = Pick<BroadcastChannel, 'postMessage' | 'close' | 'addEventListener' | 'removeEventListener'>;
type Admission = { binding: string; delivery: string };
type Access = {
    currentBinding(): string | null;
    recipient(): Promise<string>;
    offer(recipient: string, requestId: string): Promise<string | null>;
    accept(requestId: string): Promise<Admission | null>;
    reconcile(): void;
};

function validKey(key: unknown): key is CryptoKey {
    return key instanceof CryptoKey && !key.extractable && key.type === 'secret'
        && key.algorithm.name === 'AES-GCM' && 'length' in key.algorithm && key.algorithm.length === 256
        && key.usages.length === 2 && key.usages.includes('encrypt') && key.usages.includes('decrypt');
}

function deliveryChannel(delivery: string) {
    return new BroadcastChannel('mediflow.tab-delivery.' + delivery);
}

export function createTabKeyShare<T>(channel: Channel, access: Access) {
    type Published = { binding: string; value: SharedTabKey<T> };
    let published: Published | null = null;
    let epoch = 0;
    let disposed = false;
    const pending = new Map<string, { accept(): void; cancel(): void }>();
    const offers = new Set<() => void>();
    const signal = (packet: SignalPacket) => channel.postMessage(packet);

    function clear() {
        ++epoch;
        published = null;
        for (const close of offers) close();
        for (const request of pending.values()) request.cancel();
    }

    async function offer(recipient: string, requestId: string, state: Published) {
        const expiresAt = Date.now() + TAB_GRANT_LIFETIME_MS;
        const current = () => published === state && access.currentBinding() === state.binding && Date.now() < expiresAt;
        const delivery = await access.offer(recipient, requestId);
        if (!delivery || !current()) return;
        const direct = deliveryChannel(delivery);
        const close = () => {
            clearTimeout(timer);
            offers.delete(close);
            direct.close();
        };
        const timer = setTimeout(close, expiresAt - Date.now());
        offers.add(close);
        direct.onmessage = ({ data }) => {
            try {
                if (data === 'ready' && current()) direct.postMessage(state);
            } finally { close(); }
        };
        signal({ type: 'offered', requestId });
    }

    const onMessage = (event: MessageEvent<SignalPacket>) => {
        const packet = event.data;
        if (!packet || disposed) return;
        if (packet.type === 'retired') {
            if (packet.binding === access.currentBinding()) access.reconcile();
            return;
        }
        if (typeof packet.requestId !== 'string' || !TAB_REQUEST_ID.test(packet.requestId)) return;
        if (packet.type === 'request-delivery' && published && access.currentBinding() === published.binding
            && typeof packet.recipient === 'string' && /^[a-f0-9]{64}$/u.test(packet.recipient)) {
            void offer(packet.recipient, packet.requestId, published).catch(() => undefined);
        } else if (packet.type === 'offered') pending.get(packet.requestId)?.accept();
    };
    channel.addEventListener('message', onMessage as EventListener);

    return {
        async publish(value: SharedTabKey<T>): Promise<void> {
            clear();
            const snapshot = epoch;
            const binding = access.currentBinding();
            if (!binding || disposed) return;
            let key = value.key;
            if (key.extractable) {
                const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key));
                try { key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']); }
                finally { raw.fill(0); }
            }
            if (validKey(key) && snapshot === epoch && !disposed && access.currentBinding() === binding) published = { binding, value: { ...value, key } };
        },
        async request(timeoutMs = 3000): Promise<SharedTabKey<T> | null> {
            const snapshot = epoch;
            const recipient = await access.recipient();
            if (disposed || epoch !== snapshot) return null;
            const requestId = crypto.randomUUID();
            return new Promise(resolve => {
                let accepting = false;
                let direct: BroadcastChannel | null = null;
                const finish = (value: SharedTabKey<T> | null) => {
                    pending.delete(requestId);
                    clearTimeout(timer);
                    direct?.close();
                    resolve(value);
                };
                const timer = setTimeout(() => finish(null), timeoutMs);
                pending.set(requestId, {
                    accept() {
                        if (accepting) return;
                        accepting = true;
                        void access.accept(requestId).then(admission => {
                            if (!pending.has(requestId)) return;
                            if (!admission || access.currentBinding() !== admission.binding) return finish(null);
                            direct = deliveryChannel(admission.delivery);
                            direct.onmessage = ({ data }: MessageEvent<Published>) => {
                                finish(data?.binding === admission.binding && access.currentBinding() === admission.binding
                                    && validKey(data.value?.key) ? data.value : null);
                            };
                            direct.postMessage('ready');
                        }).catch(() => finish(null));
                    },
                    cancel: () => finish(null),
                });
                signal({ type: 'request-delivery', requestId, recipient });
            });
        },
        announceRetirement(binding: string): void {
            signal({ type: 'retired', binding });
        },
        clear,
        dispose(): void {
            clear(); disposed = true;
            channel.removeEventListener('message', onMessage as EventListener); channel.close();
        },
    };
}
