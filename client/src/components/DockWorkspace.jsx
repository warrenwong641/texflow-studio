import React, { useState, useRef } from 'react';
import {
  FileCode2,
  FileText,
  BookOpen,
  Terminal,
  History,
  Sparkles,
  X,
  Columns2,
  Rows2,
  Layers,
} from 'lucide-react';

function getTabIcon(tab) {
  switch (tab?.type) {
    case 'tex':
    case 'bib':
      return <FileCode2 size={13} />;
    case 'compiled-pdf':
      return <FileText size={13} style={{ color: 'var(--accent)' }} />;
    case 'ref-pdf':
      return <BookOpen size={13} style={{ color: 'var(--warm)' }} />;
    case 'ref-snippets':
    case 'outline-blocks':
      return <Layers size={13} style={{ color: 'var(--accent)' }} />;
    case 'compile':
      return <Terminal size={13} />;
    case 'history':
      return <History size={13} />;
    case 'ai-chat':
    case 'outline-controls':
      return <Sparkles size={13} style={{ color: 'var(--accent)' }} />;
    default:
      return <FileText size={13} />;
  }
}

function DockPane({
  pane,
  tabsMap,
  focusedPaneId,
  onFocusPane,
  onActivateTab,
  onCloseTab,
  onDropTab,
  onSplitTab,
  renderTabContent,
}) {
  const [dropZone, setDropZone] = useState(null);
  const paneRef = useRef(null);

  const computeDropZone = (e) => {
    const rect = paneRef.current?.getBoundingClientRect();
    if (!rect) return 'center';
    const relX = (e.clientX - rect.left) / rect.width;
    const relY = (e.clientY - rect.top) / rect.height;
    if (relX < 0.24) return 'left';
    if (relX > 0.76) return 'right';
    if (relY < 0.24) return 'top';
    if (relY > 0.76) return 'bottom';
    return 'center';
  };

  const handleDragOverBody = (e) => {
    if (!e.dataTransfer.types.includes('text/texflow-tab')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDropZone(computeDropZone(e));
  };

  const handleDropBody = (e) => {
    const draggedTabId = e.dataTransfer.getData('text/texflow-tab');
    setDropZone(null);
    if (!draggedTabId) return;
    e.preventDefault();
    const zone = computeDropZone(e);
    onDropTab(draggedTabId, pane.id, zone, null);
  };

  const activeTab = tabsMap[pane.activeTabId] || null;

  return (
    <div
      ref={paneRef}
      className={`dock-pane ${focusedPaneId === pane.id ? 'focused' : ''}`}
      onMouseDown={() => onFocusPane(pane.id)}
      onDragOver={handleDragOverBody}
      onDragLeave={(e) => {
        if (!paneRef.current?.contains(e.relatedTarget)) setDropZone(null);
      }}
      onDrop={handleDropBody}
    >
      <div
        className="pane-tabbar"
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('text/texflow-tab')) {
            e.preventDefault();
            setDropZone('center');
          }
        }}
        onDrop={(e) => {
          const draggedTabId = e.dataTransfer.getData('text/texflow-tab');
          setDropZone(null);
          if (draggedTabId) {
            e.preventDefault();
            e.stopPropagation();
            onDropTab(draggedTabId, pane.id, 'center', null);
          }
        }}
      >
        <div className="pane-tabs-scroll">
          {pane.tabIds.map((tabId, idx) => {
            const tab = tabsMap[tabId];
            if (!tab) return null;
            const isActive = pane.activeTabId === tabId;
            return (
              <div
                key={tabId}
                className={`pane-tab ${isActive ? 'active' : ''}`}
                draggable
                title={`${tab.title} — drag to reorder or dock to any split edge`}
                onClick={() => onActivateTab(tabId, pane.id)}
                onDragStart={(e) => {
                  e.dataTransfer.setData('text/texflow-tab', tabId);
                  e.dataTransfer.effectAllowed = 'move';
                }}
                onDragOver={(e) => {
                  if (e.dataTransfer.types.includes('text/texflow-tab')) {
                    e.preventDefault();
                    e.stopPropagation();
                  }
                }}
                onDrop={(e) => {
                  const draggedTabId = e.dataTransfer.getData('text/texflow-tab');
                  setDropZone(null);
                  if (draggedTabId) {
                    e.preventDefault();
                    e.stopPropagation();
                    onDropTab(draggedTabId, pane.id, 'center', idx);
                  }
                }}
              >
                {getTabIcon(tab)}
                <span className="pane-tab-title">{tab.title}</span>
                {tab.dirty && <span className="tab-dirty-dot" title="Unsaved changes" />}
                <button
                  type="button"
                  className="tab-close-btn"
                  title="Close tab"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab(tabId);
                  }}
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}
        </div>

        {activeTab && (
          <div className="pane-actions">
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              title="Split active tab right"
              onClick={() => onSplitTab(activeTab.id, pane.id, 'right')}
            >
              <Columns2 size={13} />
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              title="Split active tab down"
              onClick={() => onSplitTab(activeTab.id, pane.id, 'bottom')}
            >
              <Rows2 size={13} />
            </button>
          </div>
        )}
      </div>

      <div className="pane-body">
        {activeTab ? (
          renderTabContent(activeTab, pane.id)
        ) : (
          <div
            style={{
              flex: 1,
              display: 'grid',
              placeItems: 'center',
              color: 'var(--text-muted)',
              fontSize: 13,
              padding: 20,
              textAlign: 'center',
            }}
          >
            <div>
              <p style={{ margin: '0 0 6px', fontWeight: 600 }}>Empty Pane</p>
              <p style={{ margin: 0, fontSize: 12 }}>
                Click any file or Reference PDF in the sidebar, or drag any tab here.
              </p>
            </div>
          </div>
        )}

        {dropZone && (
          <div className="drop-overlay">
            <div className={`drop-preview ${dropZone}`} />
          </div>
        )}
      </div>
    </div>
  );
}

function DockNode({
  node,
  tabsMap,
  focusedPaneId,
  onFocusPane,
  onActivateTab,
  onCloseTab,
  onDropTab,
  onSplitTab,
  onResizeSplit,
  renderTabContent,
}) {
  const splitRef = useRef(null);
  const [dragging, setDragging] = useState(false);

  if (!node) return null;

  if (node.type === 'pane') {
    return (
      <DockPane
        pane={node}
        tabsMap={tabsMap}
        focusedPaneId={focusedPaneId}
        onFocusPane={onFocusPane}
        onActivateTab={onActivateTab}
        onCloseTab={onCloseTab}
        onDropTab={onDropTab}
        onSplitTab={onSplitTab}
        renderTabContent={renderTabContent}
      />
    );
  }

  const startResize = (e) => {
    e.preventDefault();
    setDragging(true);
    const container = splitRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();

    const onMove = (ev) => {
      const ratio =
        node.direction === 'horizontal'
          ? (ev.clientX - rect.left) / rect.width
          : (ev.clientY - rect.top) / rect.height;
      onResizeSplit(node.id, ratio);
    };

    const onUp = () => {
      setDragging(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const firstPct = `${(node.ratio * 100).toFixed(2)}%`;
  const secondPct = `${((1 - node.ratio) * 100).toFixed(2)}%`;

  return (
    <div ref={splitRef} className={`dock-split ${node.direction}`}>
      <div className="dock-split-child" style={{ flexBasis: firstPct, flexGrow: 0, flexShrink: 0 }}>
        <DockNode
          node={node.first}
          tabsMap={tabsMap}
          focusedPaneId={focusedPaneId}
          onFocusPane={onFocusPane}
          onActivateTab={onActivateTab}
          onCloseTab={onCloseTab}
          onDropTab={onDropTab}
          onSplitTab={onSplitTab}
          onResizeSplit={onResizeSplit}
          renderTabContent={renderTabContent}
        />
      </div>

      <div
        className={`dock-resizer ${node.direction} ${dragging ? 'dragging' : ''}`}
        onMouseDown={startResize}
      />

      <div className="dock-split-child" style={{ flexBasis: secondPct, flexGrow: 1, flexShrink: 1 }}>
        <DockNode
          node={node.second}
          tabsMap={tabsMap}
          focusedPaneId={focusedPaneId}
          onFocusPane={onFocusPane}
          onActivateTab={onActivateTab}
          onCloseTab={onCloseTab}
          onDropTab={onDropTab}
          onSplitTab={onSplitTab}
          onResizeSplit={onResizeSplit}
          renderTabContent={renderTabContent}
        />
      </div>
    </div>
  );
}

export default function DockWorkspace(props) {
  return (
    <div className="dock-root">
      <DockNode node={props.layout} {...props} />
    </div>
  );
}
