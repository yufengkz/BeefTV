import { motion, useReducedMotion } from "motion/react";
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { useMemo } from "react";

import { CanvasCreateMenu, type CanvasCreateCommand } from "@/components/canvas/canvas-create-menu";
import { useCanvasOverlayLayer } from "@/components/canvas/canvas-overlay-layer";
import { canvasThemes } from "@/lib/canvas-theme";
import { aceternityMotion } from "@/lib/aceternity-motion";
import { subscribeCanvasGraphicsViewportPreview, subscribeCanvasNodeDragPreview, subscribeCanvasViewportPreview } from "@/lib/canvas/canvas-live-viewport";
import { getAttachedNodePanelPosition, getNodePanelPosition } from "@/lib/canvas/canvas-viewport";
import { getNodeIcon } from "@/lib/canvas/node-registry";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { CanvasNodeType, type CanvasNodeData, type ConnectionHandle, type Position, type ViewportTransform } from "@/types/canvas";

export type PendingConnectionCreate = {
    connection: ConnectionHandle;
    position: Position;
    quick?: boolean;
    batchSourceNodeIds?: string[];
};

export function CanvasSelectionToolbar({ anchorRef, containerRef, count, selectedBounds, children }: { anchorRef: RefObject<HTMLDivElement | null>; containerRef: RefObject<HTMLDivElement | null>; count: number; selectedBounds?: { left: number; top: number; width: number; height: number } | null; children: ReactNode }) {
    const theme = canvasThemes[useActiveTheme()];
    const reducedMotion = useReducedMotion();
    const toolbarRef = useRef<HTMLDivElement>(null);
    const [anchor, setAnchor] = useState<{ left: number; top: number; placement: "above" | "below" } | null>(null);

    useLayoutEffect(() => {
        const element = anchorRef.current;
        const container = containerRef.current;
        if (!element || !container) {
            setAnchor(null);
            return;
        }

        let containerBounds = container.getBoundingClientRect();
        let toolbarWidth = toolbarRef.current?.offsetWidth || 320;
        let toolbarHeight = toolbarRef.current?.offsetHeight || 38;
        const applyPosition = (left: number, top: number, placement: "above" | "below") => {
            const toolbar = toolbarRef.current;
            if (toolbar) {
                toolbar.style.transform = placement === "above"
                    ? `translate3d(${left}px, ${top}px, 0) translate(-50%, -100%)`
                    : `translate3d(${left}px, ${top}px, 0) translateX(-50%)`;
                return;
            }
            setAnchor((current) => (current?.left === left && current.top === top && current.placement === placement ? current : { left, top, placement }));
        };
        const update = (liveViewport?: ViewportTransform) => {
            const halfWidth = Math.min(toolbarWidth / 2, Math.max(0, containerBounds.width / 2 - 12));
            let center: number;
            let boundsTop: number;
            let boundsBottom: number;
            if (liveViewport && selectedBounds) {
                // O(1) math during preview frames avoids flushing WebKit layout right after world transform writes.
                const pad = 12;
                const leftPx = liveViewport.x + selectedBounds.left * liveViewport.k - pad;
                const widthPx = selectedBounds.width * liveViewport.k + pad * 2;
                boundsTop = liveViewport.y + selectedBounds.top * liveViewport.k - pad;
                boundsBottom = boundsTop + selectedBounds.height * liveViewport.k + pad * 2;
                center = leftPx + widthPx / 2;
            } else {
                const bounds = element.getBoundingClientRect();
                center = bounds.left - containerBounds.left + bounds.width / 2;
                boundsTop = bounds.top - containerBounds.top;
                boundsBottom = bounds.bottom - containerBounds.top;
            }
            const left = Math.min(Math.max(center, 12 + halfWidth), Math.max(12 + halfWidth, containerBounds.width - 12 - halfWidth));
            const placement = boundsTop - toolbarHeight - 8 >= 68 ? "above" : "below";
            const top = placement === "above" ? boundsTop - 8 : Math.min(boundsBottom + 8, containerBounds.height - toolbarHeight - 12);
            applyPosition(left, top, placement);
        };
        const measure = () => {
            containerBounds = container.getBoundingClientRect();
            toolbarWidth = toolbarRef.current?.offsetWidth || 320;
            toolbarHeight = toolbarRef.current?.offsetHeight || 38;
            update();
        };

        measure();
        const resizeObserver = new ResizeObserver(measure);
        resizeObserver.observe(element);
        resizeObserver.observe(container);
        if (toolbarRef.current) resizeObserver.observe(toolbarRef.current);
        const unsubscribeViewport = selectedBounds
            ? subscribeCanvasGraphicsViewportPreview(container, (next) => update(next))
            : subscribeCanvasViewportPreview(container, () => update());
        window.addEventListener("resize", measure);
        return () => {
            resizeObserver.disconnect();
            unsubscribeViewport();
            window.removeEventListener("resize", measure);
        };
    }, [anchorRef, containerRef, count, selectedBounds?.height, selectedBounds?.left, selectedBounds?.top, selectedBounds?.width]);

    if (!anchor) return null;
    const initialTransform = anchor.placement === "above"
        ? `translate3d(${anchor.left}px, ${anchor.top}px, 0) translate(-50%, -100%)`
        : `translate3d(${anchor.left}px, ${anchor.top}px, 0) translateX(-50%)`;
    return (
        <div
            ref={toolbarRef}
            data-canvas-no-zoom
            className="absolute z-[var(--z-panel-floating)] max-w-[calc(100%_-_24px)]"
            style={{ left: 0, top: 0, transform: initialTransform, color: theme.node.text, transformOrigin: anchor.placement === "above" ? "bottom center" : "top center" }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
        >
            <motion.div initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.9, y: anchor.placement === "above" ? 8 : -8 }} animate={{ opacity: 1, scale: 1, y: 0 }} transition={aceternityMotion.spring.panel} className="flex items-center gap-2">
                <span className="aceternity-floating-panel shrink-0 rounded-full border px-2.5 py-1.5 text-[var(--fs-tiny)] font-semibold tabular-nums backdrop-blur-2xl" style={{ background: theme.spatial.elevated, borderColor: theme.toolbar.border, color: theme.accent.primary }}>已选 {count}</span>
                <div className="max-w-[min(560px,calc(100vw-90px))]">{children}</div>
            </motion.div>
        </div>
    );
}

export function CanvasNodePanelOverlay({ node, viewport, containerRef, panelWidth, panelMinWidth = 660, panelMaxWidth = 920, panelWidthScale = 1.5, panelHeight = 190, dragOffset, isDragging = false, allowOverflow = false, keepBelowNode = false, avoidBottomDock = false, className, children }: { node: CanvasNodeData; viewport: ViewportTransform; containerRef: RefObject<HTMLDivElement | null>; panelWidth?: number; panelMinWidth?: number; panelMaxWidth?: number; panelWidthScale?: number; panelHeight?: number; dragOffset?: Position | null; isDragging?: boolean; allowOverflow?: boolean; keepBelowNode?: boolean; avoidBottomDock?: boolean; className?: string; children: ReactNode }) {
    const panelRef = useRef<HTMLDivElement>(null);
    const { bringToFront, zIndex } = useCanvasOverlayLayer(`node-panel:${node.id}`, "var(--z-modal-overlay)");
    const initialWidth = resolveNodePanelWidth(node, viewport, panelWidth, panelMinWidth, panelMaxWidth, panelWidthScale);
    const initialPosition = getNodePanelPosition(node, viewport, { width: containerRef.current?.clientWidth || 0, height: containerRef.current?.clientHeight || 0 }, initialWidth, panelHeight, dragOffset, keepBelowNode, avoidBottomDock);

    useLayoutEffect(() => {
        bringToFront();
    }, [bringToFront]);

    useLayoutEffect(() => {
        const container = containerRef.current;
        const panel = panelRef.current;
        if (!container || !panel) return;
        let liveViewport = viewport;
        let liveDragOffset = dragOffset;
        let viewportSize = { width: container.clientWidth, height: container.clientHeight };
        let lastWidth = -1;
        let cachedNodeElement = container.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(node.id)}"]`);
        const update = (nextViewport: ViewportTransform, allowDomMeasure = false) => {
            liveViewport = nextViewport;
            const nextWidth = resolveNodePanelWidth(node, nextViewport, panelWidth, panelMinWidth, panelMaxWidth, panelWidthScale);
            if (nextWidth !== lastWidth) {
                lastWidth = nextWidth;
                panel.style.width = `${nextWidth}px`;
            }
            // Preview frames must stay pure O(1) math so pan/zoom/drag never force a
            // synchronous WebKit layout flush right after mutating the world transform.
            const position = allowDomMeasure && cachedNodeElement?.isConnected
                ? getAttachedNodePanelPosition(cachedNodeElement, container, nextWidth, panelHeight, keepBelowNode, avoidBottomDock)
                : getNodePanelPosition(node, nextViewport, viewportSize, nextWidth, panelHeight, liveDragOffset, keepBelowNode, avoidBottomDock);
            panel.style.transform = `translate3d(${position.left}px, ${position.top}px, 0)`;
        };
        update(viewport, true);
        const resizeObserver = new ResizeObserver(() => {
            viewportSize = { width: container.clientWidth, height: container.clientHeight };
            if (!cachedNodeElement?.isConnected) {
                cachedNodeElement = container.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(node.id)}"]`);
            }
            update(liveViewport, true);
        });
        resizeObserver.observe(container);
        const unsubscribeViewport = subscribeCanvasGraphicsViewportPreview(container, (next) => update(next, false));
        const unsubscribeDrag = subscribeCanvasNodeDragPreview(container, (preview) => {
            liveDragOffset = preview?.nodeIds.has(node.id) ? { x: preview.x, y: preview.y } : null;
            update(liveViewport, false);
        });
        return () => {
            resizeObserver.disconnect();
            unsubscribeViewport();
            unsubscribeDrag();
        };
    }, [avoidBottomDock, containerRef, dragOffset?.x, dragOffset?.y, isDragging, keepBelowNode, node.height, node.id, node.position.x, node.position.y, node.width, panelHeight, panelMaxWidth, panelMinWidth, panelWidth, panelWidthScale, viewport]);

    return (
        <div
            ref={panelRef}
            data-canvas-no-zoom
            data-canvas-node-panel
            className={`thin-scrollbar absolute max-w-[calc(100%_-_24px)] ${allowOverflow ? "overflow-visible" : "overflow-y-auto"}${className ? ` ${className}` : ""}`}
            style={{ left: 0, top: 0, transform: `translate3d(${initialPosition.left}px, ${initialPosition.top}px, 0)`, width: initialWidth, maxHeight: allowOverflow ? "none" : "calc(100% - 84px)", zIndex }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDownCapture={bringToFront}
            onFocusCapture={bringToFront}
            onPointerDown={(event) => event.stopPropagation()}
        >
            {children}
        </div>
    );
}

function resolveNodePanelWidth(node: CanvasNodeData, viewport: ViewportTransform, requestedWidth?: number, minWidth = 660, maxWidth = 920, widthScale = 1.5) {
    if (requestedWidth) return requestedWidth;
    return clamp(Math.round(node.width * viewport.k * widthScale), minWidth, maxWidth);
}

export type ConnectionCreateNodeType =
    | CanvasNodeType.Image
    | CanvasNodeType.Text
    | CanvasNodeType.Script
    | CanvasNodeType.BatchTable
    | CanvasNodeType.Video
    | CanvasNodeType.Audio
    | CanvasNodeType.Drawing
    | CanvasNodeType.Config;

export function buildConnectionCreateMenuSpec(
    pending: PendingConnectionCreate,
    getDisabledReason: (type: ConnectionCreateNodeType) => string,
    onCreate: (type: ConnectionCreateNodeType) => void,
    onClose: () => void,
): { title: string; commands: CanvasCreateCommand[] } {
    const create = (type: ConnectionCreateNodeType) => () => {
        onCreate(type);
        onClose();
    };
    const command = (id: string, label: string, type: ConnectionCreateNodeType, disabledReason?: string): CanvasCreateCommand => ({
        id,
        label,
        icon: getNodeIcon(type),
        section: "node",
        disabledReason,
        onClick: create(type),
    });
    const baseCommands = [
        command("text", "文本", CanvasNodeType.Text, getDisabledReason(CanvasNodeType.Text)),
        command("image", "图片", CanvasNodeType.Image, getDisabledReason(CanvasNodeType.Image)),
        command("video", "视频", CanvasNodeType.Video, getDisabledReason(CanvasNodeType.Video)),
        command("audio", "音频", CanvasNodeType.Audio, getDisabledReason(CanvasNodeType.Audio)),
    ];
    if (pending.connection.handleType === "target") {
        return { title: "添加上游输入", commands: baseCommands };
    }
    const isBatch = Boolean(pending.batchSourceNodeIds && pending.batchSourceNodeIds.length > 1);
    return {
        title: isBatch ? "引用所选节点生成" : "引用该节点生成",
        commands: [
            ...baseCommands,
            command("director", "导演台", CanvasNodeType.Config, "暂不可用"),
            command("script", "脚本", CanvasNodeType.Script, "暂不可用"),
        ],
    };
}

export function CanvasConnectionCreateMenu({ pending, viewport, viewportSize, containerRef, canCreateDrawing: _canCreateDrawing, getDisabledReason, onCreate, onClose }: { pending: PendingConnectionCreate; viewport: ViewportTransform; viewportSize: { width: number; height: number }; containerRef: RefObject<HTMLDivElement | null>; canCreateDrawing?: boolean; getDisabledReason: (type: ConnectionCreateNodeType) => string; onCreate: (type: ConnectionCreateNodeType) => void; onClose: () => void }) {
    const theme = canvasThemes[useActiveTheme()];
    const menuRef = useRef<HTMLDivElement>(null);
    const { bringToFront, zIndex } = useCanvasOverlayLayer("connection-create-menu", "var(--z-modal-overlay)");
    const menuWidth = Math.min(216, viewportSize.width - 24);
    const menuHeight = pending.connection.handleType === "target" ? 248 : 350;
    const gap = 12;
    const initialPosition = getConnectionMenuPosition(pending.position, viewport, viewportSize, menuWidth, menuHeight, gap);
    const { title, commands } = useMemo(
        () => buildConnectionCreateMenuSpec(pending, getDisabledReason, onCreate, onClose),
        [getDisabledReason, onClose, onCreate, pending],
    );

    useLayoutEffect(() => {
        bringToFront();
    }, [bringToFront]);

    useLayoutEffect(() => {
        const container = containerRef.current;
        const menu = menuRef.current;
        if (!container || !menu) return;
        let containerBounds = container.getBoundingClientRect();
        let measuredWidth = menu.offsetWidth || menuWidth;
        let measuredHeight = menu.offsetHeight || menuHeight;
        let liveViewport = viewport;
        const update = (nextViewport: ViewportTransform) => {
            liveViewport = nextViewport;
            const position = getConnectionMenuPosition(pending.position, nextViewport, { width: containerBounds.width, height: containerBounds.height }, measuredWidth, measuredHeight, gap);
            menu.style.transform = `translate3d(${position.left}px, ${position.top}px, 0)`;
        };
        const measure = () => {
            containerBounds = container.getBoundingClientRect();
            measuredWidth = menu.offsetWidth || menuWidth;
            measuredHeight = menu.offsetHeight || menuHeight;
            update(liveViewport);
        };
        measure();
        const resizeObserver = new ResizeObserver(measure);
        resizeObserver.observe(container);
        resizeObserver.observe(menu);
        const unsubscribe = subscribeCanvasViewportPreview(container, update);
        return () => {
            resizeObserver.disconnect();
            unsubscribe();
        };
    }, [containerRef, menuHeight, menuWidth, pending.position, viewport, viewportSize.height, viewportSize.width]);

    return (
        <motion.div
            ref={menuRef}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: aceternityMotion.duration.instant, ease: aceternityMotion.easing.enter }}
            className="thin-scrollbar absolute origin-top-left overflow-x-hidden overflow-y-auto rounded-[var(--r-2xl)] border p-2"
            data-canvas-no-zoom
            data-connection-create-menu
            aria-label={title}
            onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}
            style={{ width: menuWidth, maxHeight: Math.max(120, viewportSize.height - 84), left: 0, top: 0, transform: `translate3d(${initialPosition.left}px, ${initialPosition.top}px, 0)`, zIndex, background: theme.spatial.elevated, borderColor: theme.toolbar.border, color: theme.node.text }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDownCapture={bringToFront}
            onFocusCapture={bringToFront}
            onPointerDown={(event) => event.stopPropagation()}
        >
            <CanvasCreateMenu commands={commands} layout="list" title={title} showSectionTitles={false} showResources={false} />
        </motion.div>
    );
}

function clamp(value: number, min: number, max: number) {
    return Math.min(Math.max(value, min), max);
}

function getConnectionMenuPosition(position: Position, viewport: ViewportTransform, viewportSize: { width: number; height: number }, menuWidth: number, menuHeight: number, gap: number) {
    const screenX = viewport.x + position.x * viewport.k;
    const screenY = viewport.y + position.y * viewport.k;
    return {
        left: clamp(screenX, gap, Math.max(gap, viewportSize.width - menuWidth - gap)),
        top: clamp(screenY, 72, Math.max(72, viewportSize.height - menuHeight - gap)),
    };
}
