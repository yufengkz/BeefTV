import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

import { CachedResourceImage } from "@/components/cached-resource-image";
import { canvasThemes, type CanvasTheme } from "@/lib/canvas-theme";
import { isFrameNode } from "@/lib/canvas/canvas-frame";
import { buildLibTVImagePreviewUrl } from "@/lib/canvas/libtv-import";
import { getNodeLabel } from "@/lib/canvas/node-registry/node-registry";
import { subscribeCanvasViewportPreview } from "@/lib/canvas/canvas-live-viewport";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { CanvasNodeType, type CanvasNodeData, type ViewportTransform } from "@/types/canvas";

const MINIMAP_WIDTH = 240;
const MINIMAP_HEIGHT = 160;
const MINIMAP_IMAGE_PREVIEW_LIMIT = 24;
const MINIMAP_LABEL_LIMIT = 48;

type MinimapNodesLayerProps = {
    displayNodes: CanvasNodeData[];
    worldBounds: { x: number; y: number; w: number; h: number };
    scale: number;
    offset: { x: number; y: number };
    showImagePreviews: boolean;
    theme: CanvasTheme;
    containerRef: RefObject<HTMLDivElement | null>;
};

const MinimapNodesLayer = memo(function MinimapNodesLayer({
    displayNodes,
    worldBounds,
    scale,
    offset,
    showImagePreviews,
    theme,
    containerRef,
}: MinimapNodesLayerProps) {
    const showLabels = displayNodes.length <= MINIMAP_LABEL_LIMIT;
    return (
        <>
            {displayNodes.map((node) => {
                const posX = (node.position.x - worldBounds.x) * scale + offset.x;
                const posY = (node.position.y - worldBounds.y) * scale + offset.y;
                const frame = isFrameNode(node);
                const color = node.type === CanvasNodeType.Image ? "#10b981" : node.type === CanvasNodeType.Video ? "#f97316" : node.type === CanvasNodeType.Audio ? "#a855f7" : node.type === CanvasNodeType.Config ? "#60a5fa" : node.type === CanvasNodeType.Skill ? "#818cf8" : frame ? theme.frame.stroke : theme.node.muted;
                const imagePreviewSource = showImagePreviews && node.type === CanvasNodeType.Image ? getImagePreviewSource(node) : "";
                const nodeLabel = showLabels ? node.title?.trim() || getNodeLabel(node.type) : "";
                return (
                    <div
                        key={node.id}
                        className="absolute rounded-[1px]"
                        style={{
                            left: posX,
                            top: posY,
                            width: Math.max(node.width * scale, 2),
                            height: Math.max(node.height * scale, 2),
                            backgroundColor: frame ? (node.metadata?.frame?.collapsed ? theme.frame.preview : "transparent") : color,
                            border: frame ? `1px solid ${color}` : undefined,
                            opacity: frame ? 0.95 : 0.8,
                        }}
                    >
                        {imagePreviewSource || (showImagePreviews && node.type === CanvasNodeType.Image && node.metadata?.storageKey) ? (
                            <div className="absolute inset-0 overflow-hidden rounded-[1px]">
                                <CachedResourceImage
                                    storageKey={node.metadata?.storageKey}
                                    src={imagePreviewSource}
                                    previewSize={128}
                                    observerRootRef={containerRef}
                                    alt=""
                                    loading="lazy"
                                    decoding="async"
                                    draggable={false}
                                    className="size-full object-cover"
                                    fallback={null}
                                />
                            </div>
                        ) : null}
                        {showLabels ? (
                            <span
                                title={nodeLabel}
                                aria-label={nodeLabel}
                                className="pointer-events-none absolute left-0 top-0 z-[1] max-w-[7.5rem] -translate-y-1/2 truncate whitespace-nowrap rounded-[2px] border px-1 py-px text-[9px] font-medium leading-[1.15] shadow-sm"
                                style={{ color: theme.node.text, background: theme.toolbar.panel, borderColor: theme.toolbar.border }}
                            >
                                {nodeLabel}
                            </span>
                        ) : null}
                    </div>
                );
            })}
        </>
    );
});

export const Minimap = memo(function Minimap({ nodes, viewport, viewportSize, canvasContainerRef, onViewportPreviewChange, onViewportChange }: { nodes: CanvasNodeData[]; viewport: ViewportTransform; viewportSize: { width: number; height: number }; canvasContainerRef?: RefObject<HTMLDivElement | null>; onViewportPreviewChange?: (viewport: ViewportTransform) => void; onViewportChange: (viewport: ViewportTransform) => void }) {
    const theme = canvasThemes[useActiveTheme()];
    const containerRef = useRef<HTMLDivElement>(null);
    const dragRectRef = useRef<DOMRect | null>(null);
    const viewportRectRef = useRef<HTMLDivElement>(null);
    const liveViewportRef = useRef(viewport);
    const [isDragging, setIsDragging] = useState(false);
    const width = MINIMAP_WIDTH;
    const height = MINIMAP_HEIGHT;
    const displayNodes = useMemo(() => {
        const collapsedFrameIds = new Set<string>();
        for (const node of nodes) {
            if (isFrameNode(node) && node.metadata?.frame?.collapsed) collapsedFrameIds.add(node.id);
        }
        if (collapsedFrameIds.size === 0) return nodes;
        return nodes.filter((node) => !node.parentId || !collapsedFrameIds.has(node.parentId));
    }, [nodes]);
    const showImagePreviews = useMemo(() => {
        let count = 0;
        for (const node of displayNodes) {
            if (node.type === CanvasNodeType.Image && Boolean(getImagePreviewSource(node) || node.metadata?.storageKey)) {
                count += 1;
                if (count > MINIMAP_IMAGE_PREVIEW_LIMIT) return false;
            }
        }
        return true;
    }, [displayNodes]);

    const { worldBounds, scale, offset } = useMemo(() => {
        if (!displayNodes.length) {
            return { worldBounds: { x: -500, y: -500, w: 1000, h: 1000 }, scale: 0.16, offset: { x: 40, y: 0 } };
        }

        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;

        displayNodes.forEach((node) => {
            minX = Math.min(minX, node.position.x);
            minY = Math.min(minY, node.position.y);
            maxX = Math.max(maxX, node.position.x + node.width);
            maxY = Math.max(maxY, node.position.y + node.height);
        });

        minX -= 500;
        minY -= 500;
        maxX += 500;
        maxY += 500;

        const boundsWidth = maxX - minX;
        const boundsHeight = maxY - minY;
        const nextScale = Math.min(width / boundsWidth, height / boundsHeight);
        const mapContentW = boundsWidth * nextScale;
        const mapContentH = boundsHeight * nextScale;

        return {
            worldBounds: { x: minX, y: minY, w: boundsWidth, h: boundsHeight },
            scale: nextScale,
            offset: { x: (width - mapContentW) / 2, y: (height - mapContentH) / 2 },
        };
    }, [displayNodes]);

    const toMinimap = useCallback(
        (worldX: number, worldY: number) => {
            return {
                x: (worldX - worldBounds.x) * scale + offset.x,
                y: (worldY - worldBounds.y) * scale + offset.y,
            };
        },
        [offset.x, offset.y, scale, worldBounds.x, worldBounds.y],
    );

    const toWorld = useCallback(
        (minimapX: number, minimapY: number) => {
            return {
                x: (minimapX - offset.x) / scale + worldBounds.x,
                y: (minimapY - offset.y) / scale + worldBounds.y,
            };
        },
        [offset.x, offset.y, scale, worldBounds.x, worldBounds.y],
    );

    const viewportRect = useMemo(() => {
        const vx = -viewport.x / viewport.k;
        const vy = -viewport.y / viewport.k;
        const vw = viewportSize.width / viewport.k;
        const vh = viewportSize.height / viewport.k;
        const p1 = toMinimap(vx, vy);
        const p2 = toMinimap(vx + vw, vy + vh);

        return {
            x: p1.x,
            y: p1.y,
            w: Math.max(p2.x - p1.x, 4),
            h: Math.max(p2.y - p1.y, 4),
        };
    }, [toMinimap, viewport.k, viewport.x, viewport.y, viewportSize.height, viewportSize.width]);

    const updateViewportRect = useCallback((nextViewport: ViewportTransform) => {
        liveViewportRef.current = nextViewport;
        const element = viewportRectRef.current;
        if (!element) return;
        const vx = -nextViewport.x / nextViewport.k;
        const vy = -nextViewport.y / nextViewport.k;
        const p1 = toMinimap(vx, vy);
        const p2 = toMinimap(vx + viewportSize.width / nextViewport.k, vy + viewportSize.height / nextViewport.k);
        const nextWidth = `${Math.max(p2.x - p1.x, 4)}px`;
        const nextHeight = `${Math.max(p2.y - p1.y, 4)}px`;
        element.style.transform = `translate3d(${p1.x}px, ${p1.y}px, 0)`;
        if (element.style.width !== nextWidth) element.style.width = nextWidth;
        if (element.style.height !== nextHeight) element.style.height = nextHeight;
    }, [toMinimap, viewportSize.height, viewportSize.width]);

    useEffect(() => updateViewportRect(viewport), [updateViewportRect, viewport]);

    useEffect(() => {
        const canvasContainer = canvasContainerRef?.current;
        if (!canvasContainer) return;
        return subscribeCanvasViewportPreview(canvasContainer, updateViewportRect);
    }, [canvasContainerRef, updateViewportRect]);

    const updateViewportFromEvent = (event: React.PointerEvent, refreshRect = false) => {
        if (refreshRect || !dragRectRef.current) {
            dragRectRef.current = containerRef.current?.getBoundingClientRect() || null;
        }
        const rect = dragRectRef.current;
        if (!rect) return;

        const world = toWorld(event.clientX - rect.left, event.clientY - rect.top);
        const currentScale = liveViewportRef.current.k;
        const next = {
            x: viewportSize.width / 2 - world.x * currentScale,
            y: viewportSize.height / 2 - world.y * currentScale,
            k: currentScale,
        };
        liveViewportRef.current = next;
        onViewportPreviewChange?.(next);
    };

    return (
        <div
            data-canvas-minimap
            role="dialog"
            aria-label="画布小地图"
            className="absolute bottom-[calc(var(--canvas-inset-y)+var(--space-16)+var(--space-10))] left-6 z-[var(--z-panel)] overflow-hidden rounded-[var(--panel-radius)] border shadow-2xl backdrop-blur-sm lg:bottom-[calc(var(--canvas-inset-y)+var(--space-12))]"
            style={{ width, height, background: theme.toolbar.panel, borderColor: theme.toolbar.border }}
        >
            <div
                ref={containerRef}
                className="relative h-full w-full cursor-crosshair"
                onPointerDown={(event) => {
                    event.preventDefault();
                    event.currentTarget.setPointerCapture(event.pointerId);
                    setIsDragging(true);
                    updateViewportFromEvent(event, true);
                }}
                onPointerMove={(event) => {
                    if (isDragging) updateViewportFromEvent(event);
                }}
                onPointerUp={() => {
                    dragRectRef.current = null;
                    setIsDragging(false);
                    onViewportChange(liveViewportRef.current);
                }}
                onPointerCancel={() => {
                    dragRectRef.current = null;
                    setIsDragging(false);
                    onViewportChange(liveViewportRef.current);
                }}
            >
                <MinimapNodesLayer
                    displayNodes={displayNodes}
                    worldBounds={worldBounds}
                    scale={scale}
                    offset={offset}
                    showImagePreviews={showImagePreviews}
                    theme={theme}
                    containerRef={containerRef}
                />
                <div ref={viewportRectRef} className="pointer-events-none absolute rounded-[var(--r-xs)]" style={{ left: 0, top: 0, transform: `translate3d(${viewportRect.x}px, ${viewportRect.y}px, 0)`, width: viewportRect.w, height: viewportRect.h, background: `${theme.node.activeStroke}12`, boxShadow: `inset 0 0 0 1px ${theme.node.activeStroke}66` }} />
            </div>
        </div>
    );
});

function getImagePreviewSource(node: CanvasNodeData) {
    if (node.type !== CanvasNodeType.Image) return "";
    const content = node.metadata?.content || "";
    return node.metadata?.previewContent || (node.metadata?.importSource?.provider === "libtv" ? buildLibTVImagePreviewUrl(content) : content);
}
