import { useCallback, useEffect, useRef, useState, type Dispatch, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type RefObject, type SetStateAction } from "react";

import { applyCanvasAlignmentGuidesPreview, applyCanvasNodeDragPreview, applyCanvasNodeSelectionPreview, applyCanvasSelectionPreview, setCanvasNodeDraggingFlag, type CanvasAlignmentGuides } from "@/lib/canvas/canvas-live-viewport";
import { calculateNodeAlignment, createNodeAlignmentContext, sameStringSet, type NodeAlignmentContext } from "@/lib/canvas/canvas-project-domain";
import { applyFrameDrop, buildCanvasFrameDropIndex, findFrameDropTargetFromIndex, isFrameNode } from "@/lib/canvas/canvas-frame";
import { applyCanvasSelectionStrategy, canvasSelectionHitsBounds, createCanvasSelectionBounds, createCanvasSelectionSpatialIndexCache, resolveCanvasSelectionHitMode, resolveCanvasSelectionPreviewDelta, resolveCanvasSelectionStrategy } from "@/lib/canvas/canvas-selection";
import { canExportWorkflowResult, workflowAtPoint } from "@/lib/canvas/reusable-workflow-instance";
import { canvasNodeResourceId } from "@/lib/canvas/canvas-resource-id";
import { canvasNodeBounds } from "@/lib/canvas/canvas-spatial-index";
import { useCanvasPickConnectStore } from "@/lib/canvas/canvas-text-mention";
import { CanvasNodeType, type CanvasNodeData, type Position, type SelectionBox, type ViewportTransform } from "@/types/canvas";
import type { CanvasPageUiStoreHook } from "@/stores/canvas/use-canvas-page-ui-store";

type UseCanvasSelectionControllerOptions = {
    pageUi: CanvasPageUiStoreHook;
    projectId: string;
    containerRef: RefObject<HTMLDivElement | null>;
    nodesRef: { current: CanvasNodeData[] };
    viewportRef: { current: ViewportTransform };
    selectedNodeIdsRef: { current: Set<string> };
    historyPausedRef: { current: boolean };
    screenToCanvas: (clientX: number, clientY: number) => Position;
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    cancelPendingConnectionCreate: () => void;
    onCanvasSelectionStart: () => void;
    onNodeInteractionStart: (selectionModifier: boolean) => void;
    onNodeBringToFront?: (nodeId: string) => void;
    onNodeClick: (node: CanvasNodeData) => void;
    onNodeDragEnd?: (nodeId: string) => void;
    onAltDragDuplicate?: (nodeIds: string[], delta: Position) => void;
    onBatchConnectionTarget?: (event: ReactMouseEvent | ReactPointerEvent, nodeId: string) => boolean;
    onLinkedFolderDrop?: (folder: CanvasNodeData, nodes: CanvasNodeData[]) => void;
    onNodeDrop?: (nodeIds: string[], point: Position) => boolean;
    onNodeDropTarget?: (nodeIds: string[], point: Position) => string | undefined;
    onDeselect: () => void;
    snapToGrid?: boolean;
};

type DragState = {
    isDraggingNode: boolean;
    hasMoved: boolean;
    altDuplicate?: boolean;
    openPanelOnClick: boolean;
    startX: number;
    startY: number;
    draggedNodeIds: string[];
    draggedNodeIdSet: Set<string>;
    draggedRenderNodeIds: string[];
    draggedRenderNodeIdSet: Set<string>;
    initialSelectedNodes: Array<{ id: string; x: number; y: number }>;
    hasFrames: boolean;
    hasWorkflowNodes: boolean;
    canExportWorkflow: boolean;
    hasResourceId: boolean;
};

type SelectionGestureState =
    | { phase: "idle" }
    | { phase: "pending" | "selecting"; initialSelection: Set<string>; selection: SelectionBox };

const EMPTY_ALIGNMENT_GUIDES: CanvasAlignmentGuides = {};

const EMPTY_DRAG_STATE: DragState = {
    isDraggingNode: false,
    hasMoved: false,
    altDuplicate: false,
    openPanelOnClick: true,
    startX: 0,
    startY: 0,
    draggedNodeIds: [],
    draggedNodeIdSet: new Set(),
    draggedRenderNodeIds: [],
    draggedRenderNodeIdSet: new Set(),
    initialSelectedNodes: [],
    hasFrames: false,
    hasWorkflowNodes: false,
    canExportWorkflow: false,
    hasResourceId: false,
};

function snapCanvasOffsetToGrid(offset: Position, anchor: { x: number; y: number }, gridSize: number): Position {
    return {
        x: Math.round((anchor.x + offset.x) / gridSize) * gridSize - anchor.x,
        y: Math.round((anchor.y + offset.y) / gridSize) * gridSize - anchor.y,
    };
}

export function useCanvasSelectionController({
    pageUi,
    projectId,
    containerRef,
    nodesRef,
    viewportRef,
    selectedNodeIdsRef,
    historyPausedRef,
    screenToCanvas,
    setNodes,
    cancelPendingConnectionCreate,
    onCanvasSelectionStart,
    onNodeInteractionStart,
    onNodeBringToFront,
    onNodeClick,
    onNodeDragEnd,
    onAltDragDuplicate,
    onBatchConnectionTarget,
    onLinkedFolderDrop,
    onNodeDrop,
    onNodeDropTarget,
    onDeselect,
    snapToGrid = false,
}: UseCanvasSelectionControllerOptions) {
    const dragFrameRef = useRef<number | null>(null);
    const pendingNodeDragRef = useRef<Position>({ x: 0, y: 0 });
    const latestDragClientRef = useRef<Position>({ x: 0, y: 0 });
    const dragContainerOriginRef = useRef<Position>({ x: 0, y: 0 });
    const lastEmittedGuidesRef = useRef<CanvasAlignmentGuides>({});
    const alignmentContextRef = useRef<NodeAlignmentContext | null>(null);
    const lastFrameDropCheckRef = useRef(0);
    const selectionFrameRef = useRef<number | null>(null);
    const selectionBoundsElementRef = useRef<HTMLDivElement>(null);
    const selectionSpatialIndexCacheRef = useRef(createCanvasSelectionSpatialIndexCache());
    const pendingSelectionPointRef = useRef<Position | null>(null);
    const selectionGestureRef = useRef<SelectionGestureState>({ phase: "idle" });
    const nodeDraggingRef = useRef(false);
    const dragRef = useRef<DragState>({ ...EMPTY_DRAG_STATE });
    const frameDropIndexRef = useRef(buildCanvasFrameDropIndex([]));
    const draggedNodesRef = useRef<CanvasNodeData[]>([]);
    const [selectionBox, setSelectionBox] = useState<SelectionBox | null>(null);
    const [frameDropTargetId, setFrameDropTargetId] = useState<string | null>(null);
    const [isNodeDragging, setIsNodeDragging] = useState(false);
    const [nodeDropTargetId, setNodeDropTargetId] = useState<string | undefined>();
    const [dragPreview, setDragPreview] = useState<{ x: number; y: number; nodeIds: Set<string> } | null>(null);

    const resetSelectionBox = useCallback(() => {
        selectionGestureRef.current = { phase: "idle" };
        pendingSelectionPointRef.current = null;
        if (selectionFrameRef.current) cancelAnimationFrame(selectionFrameRef.current);
        selectionFrameRef.current = null;
        applyCanvasNodeSelectionPreview(containerRef.current, null);
        setSelectionBox(null);
    }, [containerRef]);

    const cancelSelectionBox = useCallback(() => {
        const gesture = selectionGestureRef.current;
        const initialSelection = gesture.phase === "selecting" ? gesture.initialSelection : null;
        resetSelectionBox();
        if (!initialSelection) return;
        const restoredSelection = new Set(initialSelection);
        if (sameStringSet(restoredSelection, selectedNodeIdsRef.current)) return;
        selectedNodeIdsRef.current = restoredSelection;
        pageUi.getState().setSelectedNodeIds(restoredSelection);
    }, [pageUi, projectId, resetSelectionBox, selectedNodeIdsRef]);

    const deselectCanvas = useCallback(() => {
        cancelPendingConnectionCreate();
        cancelSelectionBox();
        const emptySelection = new Set<string>();
        selectedNodeIdsRef.current = emptySelection;
        pageUi.getState().setSelectedNodeIds(emptySelection);
        pageUi.getState().setSelectedConnectionId(null);
        onDeselect();
    }, [pageUi, projectId, cancelPendingConnectionCreate, cancelSelectionBox, onDeselect, selectedNodeIdsRef]);

    const handleCanvasMouseDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
        cancelPendingConnectionCreate();
        onCanvasSelectionStart();
        if (event.button !== 0) return;
        const world = screenToCanvas(event.clientX, event.clientY);
        const strategy = resolveCanvasSelectionStrategy(event);
        const initialSelection = new Set(selectedNodeIdsRef.current);
        const nextSelectionBox: SelectionBox = {
            startWorldX: world.x,
            startWorldY: world.y,
            currentWorldX: world.x,
            currentWorldY: world.y,
            strategy,
            hitMode: "intersect",
            initialSelectedNodeIds: Array.from(initialSelection),
        };
        selectionGestureRef.current = { phase: "pending", initialSelection, selection: nextSelectionBox };
        selectionSpatialIndexCacheRef.current.get(nodesRef.current);
        pageUi.getState().setSelectedConnectionId(null);
    }, [pageUi, projectId, cancelPendingConnectionCreate, nodesRef, onCanvasSelectionStart, screenToCanvas, selectedNodeIdsRef]);

    const handleNodeMouseDown = useCallback((event: ReactMouseEvent | ReactPointerEvent, nodeId: string) => {
        event.stopPropagation();
        if (event.button !== 0) return;
        if (onBatchConnectionTarget?.(event, nodeId)) return;
        const currentNodes = nodesRef.current;
        const clickedNode = currentNodes.find((node) => node.id === nodeId);
        const pickTargetId = useCanvasPickConnectStore.getState().pickConnectTargetNodeId;
        if (pickTargetId && pickTargetId !== nodeId && pickTargetId === pageUi.getState().dialogNodeId) {
            // Only source nodes are picked. The prompt's own node can still be dragged.
            event.preventDefault();
            if (clickedNode) onNodeClick(clickedNode);
            return;
        }
        // Paint order is session-local UI state. Update it once at the start
        // of a real node interaction so dragging also survives deselection.
        onNodeBringToFront?.(nodeId);
        pageUi.getState().setSelectedConnectionId(null);
        const nextSelected = new Set(selectedNodeIdsRef.current);
        const isAltDuplicate = event.altKey && !event.shiftKey && !event.metaKey && !event.ctrlKey && !clickedNode?.metadata?.locked;
        const isSubtractClick = event.altKey && !isAltDuplicate;
        const isMultiSelectClick = !isSubtractClick && (event.shiftKey || event.metaKey || event.ctrlKey);
        const isSelectionModifier = isSubtractClick || isMultiSelectClick;
        onNodeInteractionStart(isSelectionModifier);

        if (isSubtractClick) nextSelected.delete(nodeId);
        else if (isMultiSelectClick) {
            if (nextSelected.has(nodeId)) nextSelected.delete(nodeId);
            else nextSelected.add(nodeId);
        } else if (!nextSelected.has(nodeId)) {
            nextSelected.clear();
            nextSelected.add(nodeId);
        }

        selectedNodeIdsRef.current = nextSelected;
        pageUi.getState().setSelectedNodeIds(nextSelected);
        if (isSelectionModifier && !nextSelected.has(nodeId)) {
            dragRef.current = { ...EMPTY_DRAG_STATE, openPanelOnClick: false };
            return;
        }

        if (clickedNode?.metadata?.locked) {
            dragRef.current = { ...EMPTY_DRAG_STATE };
            onNodeClick(clickedNode);
            return;
        }

        const draggedNodeIds: string[] = [];
        const dragIds = new Set(nextSelected);
        const frameChildrenByParent = new Map<string, string[]>();
        let hasFrames = false;
        let hasWorkflowNodes = false;
        for (const node of currentNodes) {
            if (isFrameNode(node)) hasFrames = true;
            if (node.type === CanvasNodeType.Workflow) hasWorkflowNodes = true;
            if (node.parentId) {
                const list = frameChildrenByParent.get(node.parentId);
                if (list) list.push(node.id);
                else frameChildrenByParent.set(node.parentId, [node.id]);
            }
            if (nextSelected.has(node.id)) {
                if (!node.metadata?.locked && !(node.parentId && nextSelected.has(node.parentId))) {
                    draggedNodeIds.push(node.id);
                }
                node.metadata?.batchChildIds?.forEach((childId) => dragIds.add(childId));
            }
        }
        for (const node of currentNodes) {
            if (nextSelected.has(node.id) && isFrameNode(node)) {
                frameChildrenByParent.get(node.id)?.forEach((childId) => dragIds.add(childId));
            }
        }
        for (const node of currentNodes) {
            if (dragIds.has(node.id)) node.metadata?.batchChildIds?.forEach((childId) => dragIds.add(childId));
        }
        const initialSelectedNodes: Array<{ id: string; x: number; y: number }> = [];
        const draggedNodes: CanvasNodeData[] = [];
        for (const node of currentNodes) {
            if (dragIds.has(node.id) && !node.metadata?.locked) {
                initialSelectedNodes.push({ id: node.id, x: node.position.x, y: node.position.y });
                draggedNodes.push(node);
            }
        }
        if (!initialSelectedNodes.length) return;

        frameDropIndexRef.current = hasFrames ? buildCanvasFrameDropIndex(currentNodes) : buildCanvasFrameDropIndex([]);
        draggedNodesRef.current = draggedNodes;
        const draggedRenderNodeIds = initialSelectedNodes.map((item) => item.id);
        const draggedRenderNodeIdSet = new Set(draggedRenderNodeIds);
        const singleSource = draggedNodeIds.length === 1 ? draggedNodes[0] : undefined;
        const canExportWorkflow = Boolean(singleSource && hasWorkflowNodes && canExportWorkflowResult(singleSource, currentNodes));
        const hasResourceId = Boolean(singleSource && hasWorkflowNodes && canvasNodeResourceId(singleSource));
        dragRef.current = {
            isDraggingNode: true,
            hasMoved: false,
            altDuplicate: isAltDuplicate,
            openPanelOnClick: !isMultiSelectClick,
            startX: event.clientX,
            startY: event.clientY,
            draggedNodeIds,
            draggedNodeIdSet: new Set(draggedNodeIds),
            draggedRenderNodeIds,
            draggedRenderNodeIdSet,
            initialSelectedNodes,
            hasFrames,
            hasWorkflowNodes,
            canExportWorkflow,
            hasResourceId,
        };
        historyPausedRef.current = true;
        nodeDraggingRef.current = true;
        pendingNodeDragRef.current = { x: 0, y: 0 };
        latestDragClientRef.current = { x: event.clientX, y: event.clientY };
        const containerRect = containerRef.current?.getBoundingClientRect();
        dragContainerOriginRef.current = { x: containerRect?.left || 0, y: containerRect?.top || 0 };
        lastEmittedGuidesRef.current = {};
        alignmentContextRef.current = createNodeAlignmentContext(currentNodes, initialSelectedNodes);
        lastFrameDropCheckRef.current = 0;
        setIsNodeDragging(true);
        setCanvasNodeDraggingFlag(containerRef.current, true);
        applyCanvasAlignmentGuidesPreview(containerRef.current, {});
        setDragPreview({ x: 0, y: 0, nodeIds: draggedRenderNodeIdSet });
        applyCanvasNodeDragPreview(containerRef.current, { x: 0, y: 0, nodeIds: draggedRenderNodeIdSet });
    }, [pageUi, projectId, containerRef, historyPausedRef, nodesRef, onBatchConnectionTarget, onNodeBringToFront, onNodeClick, onNodeInteractionStart, selectedNodeIdsRef]);

    const finishNodeDrag = useCallback((clientX?: number, clientY?: number) => {
        if (dragFrameRef.current) {
            cancelAnimationFrame(dragFrameRef.current);
            dragFrameRef.current = null;
        }
        if (!dragRef.current.isDraggingNode) return;
        const shouldOpenPanelOnClick = dragRef.current.openPanelOnClick;
        const wasClick = shouldOpenPanelOnClick && !dragRef.current.hasMoved && dragRef.current.draggedNodeIds.length === 1;
        const clickedNodeId = dragRef.current.draggedNodeIds[0];
        const currentViewport = viewportRef.current;
        const rawOffset = { x: clientX == null ? 0 : (clientX - dragRef.current.startX) / currentViewport.k, y: clientY == null ? 0 : (clientY - dragRef.current.startY) / currentViewport.k };
        const initialPositions = dragRef.current.initialSelectedNodes;
        const initialById = new Map(initialPositions.map((item) => [item.id, item]));
        const alignedOffset = calculateNodeAlignment(alignmentContextRef.current, rawOffset, 7 / currentViewport.k).offset;
        const { x: dx, y: dy } = snapToGrid
            ? snapCanvasOffsetToGrid(alignedOffset, initialPositions[0], 16)
            : alignedOffset;

        historyPausedRef.current = false;
        nodeDraggingRef.current = false;
        applyCanvasNodeDragPreview(containerRef.current, null);
        applyCanvasAlignmentGuidesPreview(containerRef.current, {});
        lastEmittedGuidesRef.current = {};
        setCanvasNodeDraggingFlag(containerRef.current, false);
        setIsNodeDragging(false);
        setDragPreview(null);
        const consumed = !dragRef.current.altDuplicate && dragRef.current.hasMoved && clientX != null && clientY != null && onNodeDrop?.(dragRef.current.draggedNodeIds, screenToCanvas(clientX, clientY));
        if (dragRef.current.hasMoved && !consumed) {
            if (dragRef.current.altDuplicate && onAltDragDuplicate && clientX != null && clientY != null) {
                const restored = nodesRef.current.map((node) => {
                    const initial = initialById.get(node.id);
                    return initial && (node.position.x !== initial.x || node.position.y !== initial.y) ? { ...node, position: { x: initial.x, y: initial.y } } : node;
                });
                nodesRef.current = restored;
                setNodes(restored);
                onAltDragDuplicate(dragRef.current.draggedNodeIds, { x: dx, y: dy });
            } else {
                const draggedNodeIds = new Set(dragRef.current.draggedNodeIds);
                const positioned = clientX == null || clientY == null ? nodesRef.current : nodesRef.current.map((node) => {
                    const initial = initialById.get(node.id);
                    return initial ? { ...node, position: { x: initial.x + dx, y: initial.y + dy } } : node;
                });
                const targetId = findFrameDropTargetFromIndex(frameDropIndexRef.current, draggedNodesRef.current, draggedNodeIds, { x: dx, y: dy });
                const target = targetId ? positioned.find((node) => node.id === targetId) : undefined;
                const linkedFolder = target?.metadata?.folder?.assetFolderId ? target : undefined;
                // 素材库文件夹只建立归档关系，不把画布节点变成其本地子节点。
                setNodes(linkedFolder ? positioned : applyFrameDrop(positioned, draggedNodeIds, targetId));
                if (linkedFolder) onLinkedFolderDrop?.(linkedFolder, positioned.filter((node) => draggedNodeIds.has(node.id)));
                if (clickedNodeId) onNodeDragEnd?.(clickedNodeId);
            }
        }
        setFrameDropTargetId(null);
        setNodeDropTargetId(undefined);
        alignmentContextRef.current = null;
        draggedNodesRef.current = [];
        dragRef.current = { ...EMPTY_DRAG_STATE };
        if (wasClick && clickedNodeId) {
            const clickedNode = nodesRef.current.find((node) => node.id === clickedNodeId);
            if (clickedNode) onNodeClick(clickedNode);
        }
    }, [containerRef, historyPausedRef, nodesRef, onAltDragDuplicate, onLinkedFolderDrop, onNodeClick, onNodeDragEnd, onNodeDrop, screenToCanvas, setNodes, snapToGrid, viewportRef]);

    const handleNodeDragMove = useCallback((event: MouseEvent | PointerEvent) => {
        if (!dragRef.current.isDraggingNode) return;
        if (latestDragClientRef.current.x === event.clientX && latestDragClientRef.current.y === event.clientY) return;
        latestDragClientRef.current = { x: event.clientX, y: event.clientY };
        const currentViewport = viewportRef.current;
        pendingNodeDragRef.current = { x: (event.clientX - dragRef.current.startX) / currentViewport.k, y: (event.clientY - dragRef.current.startY) / currentViewport.k };
        if (Math.abs(event.clientX - dragRef.current.startX) > 3 || Math.abs(event.clientY - dragRef.current.startY) > 3) dragRef.current.hasMoved = true;
        if (dragFrameRef.current) return;
        dragFrameRef.current = requestAnimationFrame(() => {
            const liveViewport = viewportRef.current;
            const aligned = calculateNodeAlignment(alignmentContextRef.current, pendingNodeDragRef.current, 7 / liveViewport.k);
            const latest = aligned.offset;
            const client = latestDragClientRef.current;
            const origin = dragContainerOriginRef.current;
            const point = { x: (client.x - origin.x - liveViewport.x) / liveViewport.k, y: (client.y - origin.y - liveViewport.y) / liveViewport.k };
            const now = performance.now();
            if (now - lastFrameDropCheckRef.current >= 100) {
                lastFrameDropCheckRef.current = now;
                if (dragRef.current.hasFrames) {
                    setFrameDropTargetId(findFrameDropTargetFromIndex(frameDropIndexRef.current, draggedNodesRef.current, dragRef.current.draggedNodeIdSet, latest));
                }
                if (dragRef.current.hasWorkflowNodes) {
                    setNodeDropTargetId(onNodeDropTarget?.(dragRef.current.draggedNodeIds, point));
                }
            }
            const source = dragRef.current.draggedNodeIds.length === 1 ? draggedNodesRef.current[0] : undefined;
            const compact = source && dragRef.current.hasMoved && (dragRef.current.canExportWorkflow
                || (dragRef.current.hasResourceId && workflowAtPoint(nodesRef.current, point)))
                ? { nodeId: source.id, x: point.x + 12 / liveViewport.k, y: point.y + 12 / liveViewport.k,
                    scale: Math.min(1, 120 / (source.width * liveViewport.k), 90 / (source.height * liveViewport.k)) } : undefined;
            applyCanvasNodeDragPreview(containerRef.current, {
                compact,
                x: latest.x,
                y: latest.y,
                nodeIds: dragRef.current.draggedRenderNodeIdSet,
            });
            const nextGuides = dragRef.current.hasMoved ? aligned.guides : {};
            if (lastEmittedGuidesRef.current.vertical !== nextGuides.vertical || lastEmittedGuidesRef.current.horizontal !== nextGuides.horizontal) {
                lastEmittedGuidesRef.current = nextGuides;
                applyCanvasAlignmentGuidesPreview(containerRef.current, nextGuides);
            }
            dragFrameRef.current = null;
        });
    }, [containerRef, nodesRef, viewportRef, onNodeDropTarget]);

    const updateSelectionPreview = useCallback((world: Position, commit: boolean) => {
        let gesture = selectionGestureRef.current;
        if (gesture.phase === "idle") return false;
        let selection = gesture.selection;
        if (gesture.phase === "pending") {
            const threshold = 4 / viewportRef.current.k;
            if (Math.hypot(world.x - selection.startWorldX, world.y - selection.startWorldY) < threshold) return false;
            selection = { ...selection, currentWorldX: world.x, currentWorldY: world.y, hitMode: resolveCanvasSelectionHitMode(selection.startWorldX, world.x) };
            gesture = { phase: "selecting", initialSelection: gesture.initialSelection, selection };
            selectionGestureRef.current = gesture;
            // React only learns that a gesture exists. All subsequent geometry
            // and node feedback stays outside React until pointer-up.
            setSelectionBox(selection);
        }
        const bounds = createCanvasSelectionBounds(selection.startWorldX, selection.startWorldY, world.x, world.y);
        selection = { ...selection, currentWorldX: world.x, currentWorldY: world.y, hitMode: resolveCanvasSelectionHitMode(selection.startWorldX, world.x) };
        selectionGestureRef.current = { phase: "selecting", initialSelection: gesture.initialSelection, selection };
        applyCanvasSelectionPreview(containerRef.current, selection);
        const queryBounds = { ...bounds, right: Math.max(bounds.right, bounds.left + 0.01), bottom: Math.max(bounds.bottom, bounds.top + 0.01) };
        const hitNodeIds = new Set(selectionSpatialIndexCacheRef.current
            .get(nodesRef.current)
            .query(queryBounds)
            .filter((node) => canvasSelectionHitsBounds(queryBounds, canvasNodeBounds(node), selection.hitMode))
            .map((node) => node.id));
        applyCanvasNodeSelectionPreview(containerRef.current, resolveCanvasSelectionPreviewDelta(gesture.initialSelection, hitNodeIds, selection.strategy));
        if (!commit) return true;
        const nextSelected = applyCanvasSelectionStrategy(gesture.initialSelection, hitNodeIds, selection.strategy);
        if (!sameStringSet(nextSelected, selectedNodeIdsRef.current)) {
            selectedNodeIdsRef.current = nextSelected;
            pageUi.getState().setSelectedNodeIds(nextSelected);
        }
        return true;
    }, [pageUi, projectId, containerRef, nodesRef, selectedNodeIdsRef, viewportRef]);

    const handlePointerMove = useCallback((event: PointerEvent) => {
        if (dragRef.current.isDraggingNode) {
            handleNodeDragMove(event);
            return;
        }
        const currentGesture = selectionGestureRef.current;
        if (currentGesture.phase === "idle") return;
        pendingSelectionPointRef.current = screenToCanvas(event.clientX, event.clientY);
        if (selectionFrameRef.current) return;
        selectionFrameRef.current = requestAnimationFrame(() => {
            selectionFrameRef.current = null;
            const world = pendingSelectionPointRef.current;
            if (world) updateSelectionPreview(world, false);
        });
    }, [handleNodeDragMove, screenToCanvas, updateSelectionPreview]);

    const finishSelection = useCallback((clientX: number, clientY: number) => {
        const gesture = selectionGestureRef.current;
        const hadPendingSelection = gesture.phase !== "idle";
        const strategy = gesture.phase === "idle" ? null : gesture.selection.strategy;
        if (selectionFrameRef.current) cancelAnimationFrame(selectionFrameRef.current);
        selectionFrameRef.current = null;
        const wasSelection = hadPendingSelection && updateSelectionPreview(screenToCanvas(clientX, clientY), true);
        resetSelectionBox();
        if (hadPendingSelection && !wasSelection && strategy === "replace") deselectCanvas();
    }, [deselectCanvas, resetSelectionBox, screenToCanvas, updateSelectionPreview]);

    // 重渲染只更新回调，不能拆掉进行中的手势监听并清除 iframe 保护层 / 待执行帧。
    const gestureHandlersRef = useRef({ finishNodeDrag, finishSelection, cancelSelectionBox, handleNodeDragMove, handlePointerMove });
    useEffect(() => {
        gestureHandlersRef.current = { finishNodeDrag, finishSelection, cancelSelectionBox, handleNodeDragMove, handlePointerMove };
    });

    useEffect(() => {
        const handleMouseUp = (event: MouseEvent) => {
            gestureHandlersRef.current.finishNodeDrag(event.clientX, event.clientY);
        };
        const handlePointerUp = (event: PointerEvent) => {
            gestureHandlersRef.current.finishNodeDrag(event.clientX, event.clientY);
            gestureHandlersRef.current.finishSelection(event.clientX, event.clientY);
        };
        const cancel = () => {
            gestureHandlersRef.current.finishNodeDrag();
            gestureHandlersRef.current.cancelSelectionBox();
        };
        const onMouseMove = (event: MouseEvent) => gestureHandlersRef.current.handleNodeDragMove(event);
        const onPointerMove = (event: PointerEvent) => gestureHandlersRef.current.handlePointerMove(event);
        window.addEventListener("mousemove", onMouseMove);
        window.addEventListener("mouseup", handleMouseUp);
        window.addEventListener("pointermove", onPointerMove);
        window.addEventListener("pointerup", handlePointerUp);
        window.addEventListener("pointercancel", cancel);
        window.addEventListener("blur", cancel);
        return () => {
            if (dragFrameRef.current) cancelAnimationFrame(dragFrameRef.current);
            if (selectionFrameRef.current) cancelAnimationFrame(selectionFrameRef.current);
            applyCanvasNodeDragPreview(containerRef.current, null);
            applyCanvasAlignmentGuidesPreview(containerRef.current, {});
            setCanvasNodeDraggingFlag(containerRef.current, false);
            window.removeEventListener("mousemove", onMouseMove);
            window.removeEventListener("mouseup", handleMouseUp);
            window.removeEventListener("pointermove", onPointerMove);
            window.removeEventListener("pointerup", handlePointerUp);
            window.removeEventListener("pointercancel", cancel);
            window.removeEventListener("blur", cancel);
        };
    }, [containerRef]);

    return {
        alignmentGuides: EMPTY_ALIGNMENT_GUIDES,
        cancelSelectionBox,
        deselectCanvas,
        dragPreview,
        frameDropTargetId,
        nodeDropTargetId,
        handleCanvasMouseDown,
        handleNodeMouseDown,
        isNodeDragging,
        nodeDraggingRef,
        selectionBoundsElementRef,
        selectionBox,
    };
}
