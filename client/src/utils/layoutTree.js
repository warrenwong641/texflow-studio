/**
 * Immutable binary split-tree utilities for freely arrangeable dockable tabs.
 *
 * Node types:
 *  - Pane:  { type: 'pane', id: string, tabIds: string[], activeTabId: string | null }
 *  - Split: { type: 'split', id: string, direction: 'horizontal' | 'vertical', ratio: number, first: Node, second: Node }
 */

let idCounter = 100;
export function nextNodeId(prefix = 'node') {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

export function createInitialLayout(options = {}) {
  const texTabIds =
    Array.isArray(options.texTabIds) && options.texTabIds.length > 0
      ? options.texTabIds
      : ['tex:main.tex'];
  const pdfTabIds =
    Array.isArray(options.pdfTabIds) && options.pdfTabIds.length > 0
      ? options.pdfTabIds
      : ['compiled-pdf', 'ref-snippets'];
  const compileTabIds =
    Array.isArray(options.compileTabIds) && options.compileTabIds.length > 0
      ? options.compileTabIds
      : ['compile', 'ai-chat'];

  return {
    type: 'split',
    id: 'root-split',
    direction: 'horizontal',
    ratio: 0.52,
    first: {
      type: 'pane',
      id: 'pane-editor',
      tabIds: texTabIds,
      activeTabId: texTabIds[0],
    },
    second: {
      type: 'split',
      id: 'right-split',
      direction: 'vertical',
      ratio: 0.64,
      first: {
        type: 'pane',
        id: 'pane-pdf',
        tabIds: pdfTabIds,
        activeTabId: pdfTabIds[0],
      },
      second: {
        type: 'pane',
        id: 'pane-compile',
        tabIds: compileTabIds,
        activeTabId: compileTabIds[0],
      },
    },
  };
}

/**
 * Initial 3-column dockable layout for Outline / Organize Mode:
 *   Left (~38%):   Outline Blocks (draggable concepts + skip-connection SVG arrows)
 *   Middle (~36%): Compiled PDF (auto-compiled & synced highlight on block click)
 *   Right (~26%):  Add Content, Directed Skip Links & Put Aside tray
 */
export function createOutlineInitialLayout() {
  return {
    type: 'split',
    id: 'outline-root-split',
    direction: 'horizontal',
    ratio: 0.37,
    first: {
      type: 'pane',
      id: 'pane-outline-blocks',
      tabIds: ['outline-blocks'],
      activeTabId: 'outline-blocks',
    },
    second: {
      type: 'split',
      id: 'outline-right-split',
      direction: 'horizontal',
      ratio: 0.57,
      first: {
        type: 'pane',
        id: 'pane-outline-pdf',
        tabIds: ['outline-pdf'],
        activeTabId: 'outline-pdf',
      },
      second: {
        type: 'pane',
        id: 'pane-outline-controls',
        tabIds: ['outline-controls'],
        activeTabId: 'outline-controls',
      },
    },
  };
}

export function findPaneById(node, paneId) {
  if (!node) return null;
  if (node.type === 'pane') return node.id === paneId ? node : null;
  return findPaneById(node.first, paneId) || findPaneById(node.second, paneId);
}

export function findPaneContainingTab(node, tabId) {
  if (!node) return null;
  if (node.type === 'pane') return node.tabIds.includes(tabId) ? node : null;
  return findPaneContainingTab(node.first, tabId) || findPaneContainingTab(node.second, tabId);
}

export function getAllPanes(node, out = []) {
  if (!node) return out;
  if (node.type === 'pane') {
    out.push(node);
  } else {
    getAllPanes(node.first, out);
    getAllPanes(node.second, out);
  }
  return out;
}

export function getAllOpenTabIds(node) {
  return getAllPanes(node).flatMap((p) => p.tabIds);
}

function pruneEmptyPanes(node) {
  if (!node) return null;
  if (node.type === 'pane') {
    return node.tabIds.length === 0 ? null : node;
  }
  const first = pruneEmptyPanes(node.first);
  const second = pruneEmptyPanes(node.second);
  if (!first && !second) return null;
  if (!first) return second;
  if (!second) return first;
  return { ...node, first, second };
}

export function activateTabInLayout(node, tabId) {
  if (!node) return node;
  if (node.type === 'pane') {
    if (node.tabIds.includes(tabId)) {
      return { ...node, activeTabId: tabId };
    }
    return node;
  }
  return {
    ...node,
    first: activateTabInLayout(node.first, tabId),
    second: activateTabInLayout(node.second, tabId),
  };
}

export function openTabInPane(root, tabId, preferredPaneId = null) {
  const existing = findPaneContainingTab(root, tabId);
  if (existing) {
    return activateTabInLayout(root, tabId);
  }

  const panes = getAllPanes(root);
  const targetPaneId =
    (preferredPaneId && findPaneById(root, preferredPaneId)?.id) || panes[0]?.id;

  if (!targetPaneId) {
    return {
      type: 'pane',
      id: nextNodeId('pane'),
      tabIds: [tabId],
      activeTabId: tabId,
    };
  }

  const insert = (node) => {
    if (node.type === 'pane') {
      if (node.id !== targetPaneId) return node;
      return {
        ...node,
        tabIds: [...node.tabIds, tabId],
        activeTabId: tabId,
      };
    }
    return { ...node, first: insert(node.first), second: insert(node.second) };
  };

  return insert(root);
}

export function removeTabFromLayout(root, tabId) {
  const strip = (node) => {
    if (node.type === 'pane') {
      if (!node.tabIds.includes(tabId)) return node;
      const nextIds = node.tabIds.filter((id) => id !== tabId);
      const nextActive =
        node.activeTabId === tabId ? nextIds[Math.max(0, nextIds.length - 1)] || null : node.activeTabId;
      return { ...node, tabIds: nextIds, activeTabId: nextActive };
    }
    return { ...node, first: strip(node.first), second: strip(node.second) };
  };

  const stripped = strip(root);
  const pruned = pruneEmptyPanes(stripped);
  return (
    pruned || {
      type: 'pane',
      id: nextNodeId('pane'),
      tabIds: [],
      activeTabId: null,
    }
  );
}

/**
 * Move a dragged tab onto a target pane with position:
 * 'center' | 'left' | 'right' | 'top' | 'bottom' | 'index:<N>'
 */
export function dropTabOnPane(root, tabId, targetPaneId, zone = 'center', insertIndex = null) {
  const sourcePane = findPaneContainingTab(root, tabId);

  // Reorder within the exact same pane
  if (sourcePane && sourcePane.id === targetPaneId && zone === 'center') {
    const reorder = (node) => {
      if (node.type === 'pane') {
        if (node.id !== targetPaneId) return node;
        const filtered = node.tabIds.filter((id) => id !== tabId);
        const idx = insertIndex === null ? filtered.length : Math.max(0, Math.min(insertIndex, filtered.length));
        filtered.splice(idx, 0, tabId);
        return { ...node, tabIds: filtered, activeTabId: tabId };
      }
      return { ...node, first: reorder(node.first), second: reorder(node.second) };
    };
    return reorder(root);
  }

  // Prevent splitting a single-tab pane with its own only tab
  if (sourcePane && sourcePane.id === targetPaneId && sourcePane.tabIds.length === 1) {
    return root;
  }

  // Step 1: remove tab from source pane without pruning targetPaneId if they're different
  const withoutTab = removeTabFromLayout(root, tabId);
  const targetStillExists = findPaneById(withoutTab, targetPaneId);

  if (!targetStillExists) {
    return openTabInPane(withoutTab, tabId);
  }

  const applyDrop = (node) => {
    if (node.type === 'pane') {
      if (node.id !== targetPaneId) return node;

      if (zone === 'center') {
        const nextIds = [...node.tabIds];
        const idx = insertIndex === null ? nextIds.length : Math.max(0, Math.min(insertIndex, nextIds.length));
        nextIds.splice(idx, 0, tabId);
        return { ...node, tabIds: nextIds, activeTabId: tabId };
      }

      const newPane = {
        type: 'pane',
        id: nextNodeId('pane'),
        tabIds: [tabId],
        activeTabId: tabId,
      };
      const direction = zone === 'left' || zone === 'right' ? 'horizontal' : 'vertical';
      const first = zone === 'left' || zone === 'top' ? newPane : node;
      const second = zone === 'left' || zone === 'top' ? node : newPane;

      return {
        type: 'split',
        id: nextNodeId('split'),
        direction,
        ratio: 0.5,
        first,
        second,
      };
    }

    return { ...node, first: applyDrop(node.first), second: applyDrop(node.second) };
  };

  return applyDrop(withoutTab);
}

export function updateSplitRatio(node, splitId, nextRatio) {
  const clamped = Math.max(0.15, Math.min(0.85, nextRatio));
  if (!node || node.type === 'pane') return node;
  if (node.id === splitId) {
    return { ...node, ratio: clamped };
  }
  return {
    ...node,
    first: updateSplitRatio(node.first, splitId, clamped),
    second: updateSplitRatio(node.second, splitId, clamped),
  };
}
