import type { CanvasNodeData, SelectionBox, ViewportTransform } from "@/types/canvas";

export const CANVAS_VIEWPORT_PREVIEW_EVENT = "canvas:viewport-preview";
export const CANVAS_GRAPHICS_VIEWPORT_PREVIEW_EVENT = "canvas:graphics-viewport-preview";
export const CANVAS_SELECTION_PREVIEW_EVENT = "canvas:selection-preview";
export const CANVAS_NODE_DRAG_PREVIEW_EVENT = "canvas:node-drag-preview";
export const CANVAS_ALIGNMENT_GUIDES_PREVIEW_EVENT = "canvas:alignment-guides-preview";

export type CanvasAlignmentGuides = { vertical?: number; horizontal?: number };

export type CanvasNodeDragPreview = {
    x: number;
    y: number;
    nodeIds: ReadonlySet<string>;
    compact?: { nodeId: string; x: number; y: number; scale: number };
};

/** The geometry actually displayed by the transient DOM drag transform. */
export function canvasNodeDragGeometry(node: CanvasNodeData, preview: CanvasNodeDragPreview | null): CanvasNodeData {
    if (!preview?.nodeIds.has(node.id)) return node;
    if (preview.compact?.nodeId === node.id) {
        const { x, y, scale } = preview.compact;
        return { ...node, position: { x, y }, width: node.width * scale, height: node.height * scale };
    }
    return { ...node, position: { x: node.position.x + preview.x, y: node.position.y + preview.y } };
}

type BaseTransformCache = { raw: string; x: number; y: number };

const SIMPLE_TRANSLATE_RE = /^translate(?:3d)?\(\s*(-?\d+(?:\.\d+)?)px\s*,\s*(-?\d+(?:\.\d+)?)px(?:\s*,\s*0(?:px)?)?\s*\)$/;

function parseSimpleTranslate(transform: string): BaseTransformCache | null {
    const match = SIMPLE_TRANSLATE_RE.exec(transform.trim());
    if (!match) return null;
    const x = Number(match[1]);
    const y = Number(match[2]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { raw: transform, x, y };
}

type NodeDragPreviewDomState = {
    elementsById: Map<string, HTMLElement>;
    baseTransformsById: Map<string, BaseTransformCache>;
    previousIds: Set<string>;
    compactTransform?: { element: HTMLElement; transform: string; origin: string };
    selectionBounds: HTMLElement | null;
    selectionBoundsQueried: boolean;
    selectionBoundsHidden: boolean;
};

type NodeSelectionPreviewDomState = {
    elementsById: Map<string, HTMLElement>;
    previousStates: Map<string, "include" | "remove">;
};

export type CanvasNodeSelectionPreview = {
    includeNodeIds: ReadonlySet<string>;
    removeNodeIds: ReadonlySet<string>;
};

const nodeDragPreviewDomStates = new WeakMap<HTMLDivElement, NodeDragPreviewDomState>();
const nodeSelectionPreviewDomStates = new WeakMap<HTMLDivElement, NodeSelectionPreviewDomState>();
const liveViewportElements = new WeakMap<HTMLDivElement, { worldLayer: HTMLElement | null; editorShell: HTMLElement | null }>();
const scopedScaleStates = new WeakMap<HTMLDivElement, { elements: HTMLElement[]; pinnedElements: HTMLElement[]; dirty: boolean; lastScale: number; lastLayoutScale: number }>();
const LIVE_SCALE_SELECTOR = "[data-canvas-live-scale], [data-canvas-selection-preview]";
const PINNED_LIVE_SCALE_SELECTOR = '[data-node-lod-pinned="true"] [data-canvas-live-scale], [data-node-lod-pinned="true"][data-canvas-live-scale], [data-canvas-selection-preview]';

function resolveLiveViewportElements(container: HTMLDivElement) {
    let elements = liveViewportElements.get(container);
    if (!elements) {
        elements = {
            worldLayer: container.querySelector<HTMLElement>("[data-canvas-world-layer]"),
            editorShell: typeof container.closest === "function" ? container.closest<HTMLElement>(".canvas-editor-shell") : null,
        };
        liveViewportElements.set(container, elements);
    } else if (!elements.editorShell && typeof container.closest === "function") {
        elements.editorShell = container.closest<HTMLElement>(".canvas-editor-shell");
    }
    return elements;
}

/**
 * Mirrors viewport interaction flags onto `.canvas-editor-shell` so sibling
 * floating toolbars, docks, and panels (which sit outside `[data-canvas-viewport]`)
 * disable expensive WebKit/CoreAnimation `backdrop-filter` readbacks while panning or zooming.
 */
export function setCanvasViewportInteractionFlags(container: HTMLDivElement | null, interacting: boolean, zooming = false) {
    if (!container) return;
    const shell = resolveLiveViewportElements(container).editorShell;
    if (interacting) {
        if (container.dataset.canvasViewportInteracting !== "true") container.dataset.canvasViewportInteracting = "true";
        if (shell && shell.dataset.canvasViewportInteracting !== "true") shell.dataset.canvasViewportInteracting = "true";
    } else {
        delete container.dataset.canvasViewportInteracting;
        if (shell) delete shell.dataset.canvasViewportInteracting;
    }
    if (interacting && zooming) {
        if (container.dataset.canvasViewportZooming !== "true") container.dataset.canvasViewportZooming = "true";
        if (shell && shell.dataset.canvasViewportZooming !== "true") shell.dataset.canvasViewportZooming = "true";
    } else if (!interacting) {
        delete container.dataset.canvasViewportZooming;
        if (shell) delete shell.dataset.canvasViewportZooming;
    }
}

export function setCanvasNodeDraggingFlag(container: HTMLDivElement | null, dragging: boolean) {
    if (!container) return;
    const shell = resolveLiveViewportElements(container).editorShell;
    if (dragging) {
        if (container.dataset.canvasNodeDragging !== "true") container.dataset.canvasNodeDragging = "true";
        if (shell && shell.dataset.canvasNodeDragging !== "true") shell.dataset.canvasNodeDragging = "true";
    } else {
        delete container.dataset.canvasNodeDragging;
        if (shell) delete shell.dataset.canvasNodeDragging;
    }
}

function applyScopedElementScale(element: Element, scaleStr: string, inverseStr: string, updateLayoutScale = true) {
    const style = (element as HTMLElement).style;
    if (!style) return;
    if (updateLayoutScale || !style.getPropertyValue("--canvas-live-scale")) {
        setLiveViewportProperty(style, "--canvas-live-scale", scaleStr);
    }
    setLiveViewportProperty(style, "--canvas-live-inverse-scale", inverseStr);
}

function applyScopedCanvasScale(root: Element, scale: number, updateLayoutScale = true) {
    const scaleStr = String(scale);
    const inverseStr = String(1 / Math.max(scale, 0.05));
    if (root.matches(LIVE_SCALE_SELECTOR)) applyScopedElementScale(root, scaleStr, inverseStr, updateLayoutScale);
    root.querySelectorAll(LIVE_SCALE_SELECTOR).forEach((el) => applyScopedElementScale(el, scaleStr, inverseStr, updateLayoutScale));
}

function hasRelevantLiveScaleTarget(node: Node): boolean {
    if (!(node instanceof Element)) return false;
    if (typeof node.matches === "function" && (node.matches(LIVE_SCALE_SELECTOR) || node.matches("[data-node-lod-pinned]"))) {
        return true;
    }
    return typeof node.querySelector === "function"
        && Boolean(node.querySelector(`${LIVE_SCALE_SELECTOR}, [data-node-lod-pinned]`));
}

function syncScopedCanvasScale(container: HTMLDivElement, scale: number) {
    const updateLayoutScale = container.dataset.canvasViewportZooming !== "true";
    if (typeof MutationObserver === "undefined" || !(container instanceof Node)) {
        applyScopedCanvasScale(container, scale, updateLayoutScale);
        return;
    }
    let state = scopedScaleStates.get(container);
    if (!state) {
        state = { elements: [], pinnedElements: [], dirty: true, lastScale: NaN, lastLayoutScale: NaN };
        scopedScaleStates.set(container, state);
        // Controls can mount while the camera is stationary (e.g. an image error
        // or crop toolbar). Initialize them before paint, without restyling media.
        new MutationObserver((records) => {
            const current = Number(container.style.getPropertyValue("--canvas-live-scale")) || 1;
            const allowLayoutUpdate = container.dataset.canvasViewportZooming !== "true";
            let becameDirty = false;
            for (const record of records) {
                if (record.type === "attributes") {
                    becameDirty = true;
                    applyScopedCanvasScale(record.target as Element, current, allowLayoutUpdate);
                    continue;
                }
                for (const node of record.addedNodes) {
                    if (hasRelevantLiveScaleTarget(node)) {
                        becameDirty = true;
                        applyScopedCanvasScale(node as Element, current, allowLayoutUpdate);
                    }
                }
                if (!becameDirty && record.removedNodes) {
                    for (const node of record.removedNodes) {
                        if (hasRelevantLiveScaleTarget(node)) {
                            becameDirty = true;
                            break;
                        }
                    }
                }
            }
            if (!becameDirty) return;
            state!.dirty = true;
            if (!allowLayoutUpdate) state!.lastLayoutScale = NaN;
        }).observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-canvas-live-scale", "data-canvas-selection-preview", "data-node-lod-pinned"] });
    }
    if (!state.dirty && state.lastScale === scale && (!updateLayoutScale || state.lastLayoutScale === scale)) return;
    if (state.dirty) {
        state.elements = Array.from(container.querySelectorAll<HTMLElement>(LIVE_SCALE_SELECTOR));
        state.pinnedElements = Array.from(container.querySelectorAll<HTMLElement>(PINNED_LIVE_SCALE_SELECTOR));
        state.dirty = false;
        if (!updateLayoutScale) state.lastLayoutScale = NaN;
    }
    const scaleStr = String(scale);
    const inverseStr = String(1 / Math.max(scale, 0.05));
    if (container.matches(LIVE_SCALE_SELECTOR)) applyScopedElementScale(container, scaleStr, inverseStr, updateLayoutScale);
    if (container.dataset.canvasLodDomHidden === "true") {
        state.lastScale = NaN;
        state.lastLayoutScale = NaN;
        for (const element of state.pinnedElements) applyScopedElementScale(element, scaleStr, inverseStr, updateLayoutScale);
        return;
    }
    state.lastScale = scale;
    if (updateLayoutScale) state.lastLayoutScale = scale;
    for (const element of state.elements) applyScopedElementScale(element, scaleStr, inverseStr, updateLayoutScale);
}

export function applyCanvasLiveViewport(container: HTMLDivElement | null, viewport: ViewportTransform, notify = true) {
    if (!container) return;
    const committedScale = Number(container.style.getPropertyValue("--canvas-committed-scale")) || viewport.k;
    const worldLayer = resolveLiveViewportElements(container).worldLayer;
    if (worldLayer) {
        // 平移期间直接更新合成层，避免修改容器继承变量导致所有节点重新计算样式。
        if (worldLayer.style.transformOrigin !== "0px 0px") worldLayer.style.transformOrigin = "0px 0px";
        worldLayer.style.transform = `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.k / committedScale})`;
    }
    // Keep the live camera coordinates observable to overlays and automation
    // while the world layer is moved through a compositor transform.
    setLiveViewportProperty(container.style, "--canvas-live-x", String(viewport.x));
    setLiveViewportProperty(container.style, "--canvas-live-y", String(viewport.y));
    setLiveViewportProperty(container.style, "--canvas-live-scale", String(viewport.k));
    // 外置节点标题用同一帧逆倍率抵消世界层缩放，避免等待 React 提交后再校正尺寸。
    setLiveViewportProperty(container.style, "--canvas-live-inverse-scale", String(1 / Math.max(viewport.k, 0.05)));
    // Registered camera properties do not inherit into thousands of unrelated
    // media descendants. Only controls that use screen-space sizing receive it.
    syncScopedCanvasScale(container, viewport.k);
    // 图形层必须逐帧跟随 DOM 世界层；浮层和滚动通知仍可按原频率节流。
    container.dispatchEvent(new CustomEvent<ViewportTransform>(CANVAS_GRAPHICS_VIEWPORT_PREVIEW_EVENT, { detail: viewport }));
    if (notify) {
        container.dispatchEvent(new CustomEvent<ViewportTransform>(CANVAS_VIEWPORT_PREVIEW_EVENT, { detail: viewport }));
        // Ant Design overlays watch scrollable ancestors, but CSS transforms do not emit layout events.
        container.dispatchEvent(new Event("scroll"));
    }
}

function setLiveViewportProperty(style: CSSStyleDeclaration, name: string, value: string) {
    if (style.getPropertyValue(name) !== value) style.setProperty(name, value);
}

export function subscribeCanvasGraphicsViewportPreview(container: HTMLDivElement, listener: (viewport: ViewportTransform) => void) {
    const handlePreview = (event: Event) => listener((event as CustomEvent<ViewportTransform>).detail);
    container.addEventListener(CANVAS_GRAPHICS_VIEWPORT_PREVIEW_EVENT, handlePreview);
    return () => container.removeEventListener(CANVAS_GRAPHICS_VIEWPORT_PREVIEW_EVENT, handlePreview);
}

export function subscribeCanvasViewportPreview(container: HTMLDivElement, listener: (viewport: ViewportTransform) => void) {
    const handlePreview = (event: Event) => listener((event as CustomEvent<ViewportTransform>).detail);
    container.addEventListener(CANVAS_VIEWPORT_PREVIEW_EVENT, handlePreview);
    return () => container.removeEventListener(CANVAS_VIEWPORT_PREVIEW_EVENT, handlePreview);
}

/**
 * Applies transient node movement without changing React state. Only nodes
 * currently mounted in the virtualized world are touched; the committed
 * positions are still written by the drag-end path.
 */
export function applyCanvasNodeDragPreview(container: HTMLDivElement | null, preview: CanvasNodeDragPreview | null) {
    if (!container) return;
    setCanvasNodeDraggingFlag(container, Boolean(preview));

    let state = nodeDragPreviewDomStates.get(container);
    if (!state) {
        state = {
            elementsById: new Map(),
            baseTransformsById: new Map(),
            previousIds: new Set(),
            selectionBounds: null,
            selectionBoundsQueried: false,
            selectionBoundsHidden: false,
        };
        nodeDragPreviewDomStates.set(container, state);
    }

    if (state.compactTransform && (!preview || preview.compact?.nodeId !== state.compactTransform.element.dataset.nodeId)) {
        const { element, transform, origin } = state.compactTransform;
        element.style.transform = transform;
        element.style.transformOrigin = origin;
        delete element.dataset.canvasCompactDrag;
        state.compactTransform = undefined;
    }

    if (preview) {
        // Clear only nodes that left the active drag set. Never delete and
        // re-add data-canvas-node-dragged on every frame: mutating data-*
        // attributes 60x/s forces WebKit CSS selector matching and style recalc.
        for (const nodeId of state.previousIds) {
            if (preview.nodeIds.has(nodeId)) continue;
            const el = state.elementsById.get(nodeId);
            if (el) {
                const base = state.baseTransformsById.get(nodeId);
                if (base) el.style.transform = base.raw;
                el.style.removeProperty("translate");
                el.style.removeProperty("will-change");
                delete el.dataset.canvasNodeDragged;
            }
            state.baseTransformsById.delete(nodeId);
            state.previousIds.delete(nodeId);
        }

        // Build element lookup once per drag session. For small drags (1-4 nodes),
        // direct attribute lookup avoids scanning hundreds of mounted DOM nodes.
        if (state.elementsById.size === 0) {
            if (preview.nodeIds.size <= 4 && typeof CSS !== "undefined" && typeof CSS.escape === "function") {
                for (const nodeId of preview.nodeIds) {
                    const element = container.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nodeId)}"]`);
                    if (element) state.elementsById.set(nodeId, element);
                }
            } else {
                container.querySelectorAll<HTMLElement>("[data-node-id]").forEach((element) => {
                    const nodeId = element.dataset.nodeId;
                    if (nodeId) state?.elementsById.set(nodeId, element);
                });
            }
        }

        const translateValue = `${preview.x}px ${preview.y}px 0px`;
        for (const nodeId of preview.nodeIds) {
            let element = state.elementsById.get(nodeId);
            if ((!element || !element.isConnected) && typeof CSS !== "undefined" && typeof CSS.escape === "function") {
                element = container.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nodeId)}"]`) || undefined;
                if (element) state.elementsById.set(nodeId, element);
            }
            if (!element || !element.isConnected) continue;
            if (!state.previousIds.has(nodeId)) {
                element.dataset.canvasNodeDragged = "true";
                const base = parseSimpleTranslate(element.style.transform || "");
                if (base) state.baseTransformsById.set(nodeId, base);
                element.style.willChange = base || preview.compact?.nodeId === nodeId ? "transform" : "translate";
                state.previousIds.add(nodeId);
            }
            if (preview.compact?.nodeId === nodeId) {
                if (!state.compactTransform) {
                    const base = state.baseTransformsById.get(nodeId);
                    state.compactTransform = { element, transform: base ? base.raw : element.style.transform, origin: element.style.transformOrigin };
                    element.style.transformOrigin = "left top";
                    element.dataset.canvasCompactDrag = "true";
                    element.style.removeProperty("translate");
                }
                element.style.transform = `translate(${preview.compact.x}px, ${preview.compact.y}px) scale(${preview.compact.scale})`;
            } else {
                const base = state.baseTransformsById.get(nodeId);
                if (base) {
                    element.style.transform = `translate3d(${base.x + preview.x}px, ${base.y + preview.y}px, 0)`;
                } else {
                    element.style.setProperty("translate", translateValue);
                }
            }
        }

        // Only query [data-canvas-selection-bounds] once per multi-select drag;
        // single-node drags have no selection bounds element and must not scan
        // the entire canvas DOM tree 60 times per second.
        if (preview.nodeIds.size > 1 && !state.selectionBoundsQueried) {
            state.selectionBounds = container.querySelector<HTMLElement>("[data-canvas-selection-bounds]");
            state.selectionBoundsQueried = true;
            if (state.selectionBounds?.isConnected) {
                state.selectionBounds.style.willChange = "transform";
            }
        }
        if (state.selectionBounds?.isConnected) {
            state.selectionBounds.style.transform = `translate3d(${preview.x}px, ${preview.y}px, 0)`;
            if (preview.compact && !state.selectionBoundsHidden) {
                state.selectionBounds.style.setProperty("visibility", "hidden");
                state.selectionBoundsHidden = true;
            } else if (!preview.compact && state.selectionBoundsHidden) {
                state.selectionBounds.style.removeProperty("visibility");
                state.selectionBoundsHidden = false;
            }
        }
    } else {
        for (const nodeId of state.previousIds) {
            const el = state.elementsById.get(nodeId);
            if (el) {
                const base = state.baseTransformsById.get(nodeId);
                if (base) el.style.transform = base.raw;
                el.style.removeProperty("translate");
                el.style.removeProperty("will-change");
                delete el.dataset.canvasNodeDragged;
            }
        }
        state.previousIds.clear();
        state.baseTransformsById.clear();
        if (state.selectionBounds) {
            state.selectionBounds.style.removeProperty("transform");
            state.selectionBounds.style.removeProperty("translate");
            state.selectionBounds.style.removeProperty("will-change");
        }
        if (state.selectionBoundsHidden) {
            state.selectionBounds?.style.removeProperty("visibility");
            state.selectionBoundsHidden = false;
        }
        state.elementsById.clear();
        state.selectionBounds = null;
        state.selectionBoundsQueried = false;
    }

    container.dispatchEvent(new CustomEvent<CanvasNodeDragPreview | null>(CANVAS_NODE_DRAG_PREVIEW_EVENT, { detail: preview }));
}

export function subscribeCanvasNodeDragPreview(container: HTMLDivElement, listener: (preview: CanvasNodeDragPreview | null) => void) {
    const handlePreview = (event: Event) => listener((event as CustomEvent<CanvasNodeDragPreview | null>).detail);
    container.addEventListener(CANVAS_NODE_DRAG_PREVIEW_EVENT, handlePreview);
    return () => container.removeEventListener(CANVAS_NODE_DRAG_PREVIEW_EVENT, handlePreview);
}

/**
 * Shows the selection delta on mounted nodes without changing React state.
 * The controller commits the final Set once on pointer-up.
 */
export function applyCanvasNodeSelectionPreview(container: HTMLDivElement | null, preview: CanvasNodeSelectionPreview | null) {
    if (!container) return;

    let state = nodeSelectionPreviewDomStates.get(container);
    if (!state) {
        state = { elementsById: new Map(), previousStates: new Map() };
        nodeSelectionPreviewDomStates.set(container, state);
    }

    const nextStates = new Map<string, "include" | "remove">();
    if (preview) {
        for (const nodeId of preview.includeNodeIds) nextStates.set(nodeId, "include");
        for (const nodeId of preview.removeNodeIds) nextStates.set(nodeId, "remove");
    }

    if (state.elementsById.size === 0 && nextStates.size > 0) {
        container.querySelectorAll<HTMLElement>("[data-node-id]").forEach((element) => {
            const nodeId = element.dataset.nodeId;
            if (nodeId) state?.elementsById.set(nodeId, element);
        });
    }

    for (const [nodeId, previousState] of state.previousStates) {
        if (nextStates.get(nodeId) === previousState) continue;
        state.elementsById.get(nodeId)?.removeAttribute("data-canvas-selection-preview");
    }
    for (const [nodeId, nextState] of nextStates) {
        if (state.previousStates.get(nodeId) === nextState) continue;
        const element = state.elementsById.get(nodeId);
        if (!element || !element.isConnected) continue;
        element.dataset.canvasSelectionPreview = nextState;
        applyScopedCanvasScale(element, Number(container.style.getPropertyValue("--canvas-live-scale")) || 1);
    }

    state.previousStates = nextStates;
    if (!preview) state.elementsById.clear();
}

export function applyCanvasSelectionPreview(container: HTMLDivElement | null, selection: SelectionBox) {
    container?.dispatchEvent(new CustomEvent<SelectionBox>(CANVAS_SELECTION_PREVIEW_EVENT, { detail: selection }));
}

export function subscribeCanvasSelectionPreview(container: HTMLDivElement, listener: (selection: SelectionBox) => void) {
    const handlePreview = (event: Event) => listener((event as CustomEvent<SelectionBox>).detail);
    container.addEventListener(CANVAS_SELECTION_PREVIEW_EVENT, handlePreview);
    return () => container.removeEventListener(CANVAS_SELECTION_PREVIEW_EVENT, handlePreview);
}

export function applyCanvasAlignmentGuidesPreview(container: HTMLDivElement | null, guides: CanvasAlignmentGuides) {
    container?.dispatchEvent(new CustomEvent<CanvasAlignmentGuides>(CANVAS_ALIGNMENT_GUIDES_PREVIEW_EVENT, { detail: guides }));
}

export function subscribeCanvasAlignmentGuidesPreview(container: HTMLDivElement, listener: (guides: CanvasAlignmentGuides) => void) {
    const handlePreview = (event: Event) => listener((event as CustomEvent<CanvasAlignmentGuides>).detail);
    container.addEventListener(CANVAS_ALIGNMENT_GUIDES_PREVIEW_EVENT, handlePreview);
    return () => container.removeEventListener(CANVAS_ALIGNMENT_GUIDES_PREVIEW_EVENT, handlePreview);
}
