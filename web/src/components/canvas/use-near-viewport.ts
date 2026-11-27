import { useEffect, useState, type RefObject } from "react";

type ObserverPoolEntry = {
    observer: IntersectionObserver;
    listeners: Map<Element, Set<() => void>>;
};

const defaultRootPools = new Map<string, ObserverPoolEntry>();
const elementRootPools = new WeakMap<Element, Map<string, ObserverPoolEntry>>();

function getRootPoolMap(root: Element | null): Map<string, ObserverPoolEntry> {
    if (!root) return defaultRootPools;
    let map = elementRootPools.get(root);
    if (!map) {
        map = new Map<string, ObserverPoolEntry>();
        elementRootPools.set(root, map);
    }
    return map;
}

function getOrCreatePool(root: Element | null, rootMargin: string): ObserverPoolEntry {
    const poolMap = getRootPoolMap(root);
    const existing = poolMap.get(rootMargin);
    if (existing) return existing;

    const listeners = new Map<Element, Set<() => void>>();
    const observer = new IntersectionObserver(
        (entries) => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                const callbacks = listeners.get(entry.target);
                if (!callbacks || callbacks.size === 0) continue;
                for (const callback of Array.from(callbacks)) {
                    callback();
                }
            }
        },
        { root, rootMargin },
    );

    const pool: ObserverPoolEntry = { observer, listeners };
    poolMap.set(rootMargin, pool);
    return pool;
}

/**
 * 复用同一个 (root, rootMargin) 下的 IntersectionObserver 实例，避免大画布上数百张卡片
 * 各自创建独立 observer 在 WebKit 平移/缩放时触发高频重复相交计算。
 */
export function observeElementNearViewport(
    element: Element,
    options: { root?: Element | null; rootMargin?: string },
    onIntersect: () => void,
): () => void {
    const root = options.root ?? null;
    const rootMargin = options.rootMargin ?? "0px";
    const pool = getOrCreatePool(root, rootMargin);
    let zoomWaitTimer: ReturnType<typeof setTimeout> | null = null;
    let active = true;

    const handleIntersect = () => {
        if (!active) return;
        if (element.closest('[data-canvas-viewport-zooming="true"]')) {
            if (!zoomWaitTimer) {
                const retryWhenZoomIdle = () => {
                    zoomWaitTimer = null;
                    if (!active || !element.isConnected) return;
                    if (element.closest('[data-canvas-viewport-zooming="true"]')) {
                        zoomWaitTimer = setTimeout(retryWhenZoomIdle, 80);
                        return;
                    }
                    pool.observer.unobserve(element);
                    pool.observer.observe(element);
                };
                zoomWaitTimer = setTimeout(retryWhenZoomIdle, 80);
            }
            return;
        }
        onIntersect();
    };

    let callbacks = pool.listeners.get(element);
    if (!callbacks) {
        callbacks = new Set();
        pool.listeners.set(element, callbacks);
        pool.observer.observe(element);
    }
    callbacks.add(handleIntersect);

    return () => {
        if (!active) return;
        active = false;
        if (zoomWaitTimer) {
            clearTimeout(zoomWaitTimer);
            zoomWaitTimer = null;
        }
        const current = pool.listeners.get(element);
        if (!current) return;
        current.delete(handleIntersect);
        if (current.size === 0) {
            pool.listeners.delete(element);
            pool.observer.unobserve(element);
            if (pool.listeners.size === 0) {
                pool.observer.disconnect();
                getRootPoolMap(root).delete(rootMargin);
            }
        }
    };
}

export function useNearViewport(ref: RefObject<Element | null>) {
    const [nearViewport, setNearViewport] = useState(false);
    useEffect(() => {
        const element = ref.current;
        if (!element || typeof IntersectionObserver === "undefined") {
            setNearViewport(true);
            return;
        }
        let unobserve: (() => void) | null = null;
        unobserve = observeElementNearViewport(element, { rootMargin: "600px" }, () => {
            setNearViewport(true);
            unobserve?.();
            unobserve = null;
        });
        return () => {
            unobserve?.();
            unobserve = null;
        };
    }, [ref]);
    return nearViewport;
}
