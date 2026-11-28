(() => {
  'use strict';

  const MAX_LEVELS = 10;

  const DEFAULT_HIERARCHY = [
    { id: 'level_1', name: 'Sales Person', order: 1 },
    { id: 'level_2', name: 'Merchant Head', order: 2 },
    { id: 'level_3', name: 'Merchant', order: 3 },
    { id: 'level_4', name: 'Buyer', order: 4 }
  ];

  const DB_NAME = 'SalesHierarchyPWA_DB';
  const DB_VERSION = 1;
  const STORE_NAME = 'workspaces';
  const LS_KEY = 'merchmap_pwa_workspaces_v1';
  const LS_ACTIVE_KEY = 'merchmap_pwa_active_id_v1';
  const LS_THEME_KEY = 'merchmap_pwa_theme_v1';

  /* =========================================================
     Storage Layer: IndexedDB with Automatic localStorage Fallback
     ========================================================= */
  const Storage = {
    db: null,
    useLocalStorage: false,

    async init() {
      if (typeof window === 'undefined' || !('indexedDB' in window)) {
        this.useLocalStorage = true;
        return;
      }
      try {
        this.db = await new Promise((resolve, reject) => {
          const req = indexedDB.open(DB_NAME, DB_VERSION);
          req.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
              db.createObjectStore(STORE_NAME, { keyPath: 'id' });
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      } catch (_err) {
        this.useLocalStorage = true;
      }
    },

    async getAllWorkspaces() {
      if (this.useLocalStorage || !this.db) {
        try {
          const raw = localStorage.getItem(LS_KEY);
          return raw ? JSON.parse(raw) : [];
        } catch (_e) {
          return [];
        }
      }
      return new Promise((resolve) => {
        const tx = this.db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      });
    },

    async saveWorkspace(ws) {
      if (this.useLocalStorage || !this.db) {
        try {
          const list = await this.getAllWorkspaces();
          const idx = list.findIndex((item) => item.id === ws.id);
          if (idx >= 0) list[idx] = ws;
          else list.push(ws);
          localStorage.setItem(LS_KEY, JSON.stringify(list));
        } catch (_e) { /* ignore */ }
        return;
      }
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(ws);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },

    async deleteWorkspace(id) {
      if (this.useLocalStorage || !this.db) {
        try {
          const list = (await this.getAllWorkspaces()).filter((w) => w.id !== id);
          localStorage.setItem(LS_KEY, JSON.stringify(list));
        } catch (_e) { /* ignore */ }
        return;
      }
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },

    getActiveId() {
      try {
        return localStorage.getItem(LS_ACTIVE_KEY);
      } catch (_e) {
        return null;
      }
    },

    setActiveId(id) {
      try {
        localStorage.setItem(LS_ACTIVE_KEY, id);
      } catch (_e) { /* ignore */ }
    }
  };

  /* =========================================================
     App State
     ========================================================= */
  const state = {
    workspaces: [],
    activeWorkspaceId: null,
    view: 'mindmap', // 'mindmap' | 'accordion'
    searchQuery: '',
    collapsedIds: new Set(),
    matchedIds: new Set(),
    autoExpandedIds: new Set(),
    pan: { x: 40, y: 40 },
    zoom: 1,
    isPanning: false,
    panStart: { x: 0, y: 0 },
    pinchDist: null,
    deferredPrompt: null,
    importSession: null,
    nodeModalContext: null,
    workspaceModalMode: 'create',
    confirmCallback: null,
    draftHierarchy: []
  };

  /* =========================================================
     DOM & Utility Helpers
     ========================================================= */
  const $ = (id) => document.getElementById(id);

  function uid(prefix = 'n_') {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      return prefix + crypto.randomUUID();
    }
    return prefix + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  }

  function cloneHierarchy(h) {
    return h.map((lvl, idx) => ({
      id: lvl.id || `level_${idx + 1}`,
      name: String(lvl.name || `Level ${idx + 1}`).trim(),
      order: idx + 1
    }));
  }

  function migrateWorkspace(ws) {
    const migrated = {
      id: ws.id || uid('ws_'),
      name: ws.name || 'Untitled Board',
      hierarchy: Array.isArray(ws.hierarchy) && ws.hierarchy.length > 0
        ? cloneHierarchy([...ws.hierarchy].sort((a, b) => (a.order || 0) - (b.order || 0)))
        : cloneHierarchy(DEFAULT_HIERARCHY),
      tree: Array.isArray(ws.tree) ? ws.tree : [],
      updatedAt: ws.updatedAt || new Date().toISOString()
    };

    const normalizeDepth = (nodes, depth) => {
      for (const n of nodes) {
        n.level = depth;
        if (!Array.isArray(n.children)) n.children = [];
        normalizeDepth(n.children, depth + 1);
      }
    };
    normalizeDepth(migrated.tree, 1);
    return migrated;
  }

  function getHierarchy(ws = activeWorkspace()) {
    return ws && Array.isArray(ws.hierarchy) && ws.hierarchy.length
      ? ws.hierarchy
      : DEFAULT_HIERARCHY;
  }

  function getLevelLabel(levelNum, ws = activeWorkspace()) {
    const h = getHierarchy(ws);
    return h[levelNum - 1]?.name || `Level ${levelNum}`;
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function highlightMatch(text, query) {
    const safe = escapeHtml(text);
    if (!query) return safe;
    const escapedQuery = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`(${escapedQuery})`, 'gi');
    return safe.replace(regex, '<mark>$1</mark>');
  }

  function showToast(message) {
    const container = $('toastContainer');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => toast.remove(), 3200);
  }

  function activeWorkspace() {
    return state.workspaces.find((w) => w.id === state.activeWorkspaceId) || null;
  }

  /* =========================================================
     N-Level Tree Normalization & Sample Data
     ========================================================= */
  function createSampleTree(hierarchy) {
    const depth = hierarchy.length;
    const baseRows = [
      ['Aarav Mehta', 'Vikram Rao', 'Neha Sharma', 'Zara', 'Europe Knitwear'],
      ['Aarav Mehta', 'Vikram Rao', 'Neha Sharma', 'Massimo Dutti', 'Premium Woven'],
      ['Aarav Mehta', 'Vikram Rao', 'Karan Verma', 'H&M', 'Divided & Basics'],
      ['Aarav Mehta', 'Vikram Rao', 'Karan Verma', 'COS', 'Minimalist Essentials'],
      ['Aarav Mehta', 'Sonal Kulkarni', 'Ritu Joshi', 'Marks & Spencer', 'UK Womenswear'],
      ['Aarav Mehta', 'Sonal Kulkarni', 'Ritu Joshi', 'Next', 'Kids & Jersey'],
      ['Priya Nair', 'Deepak Iyer', 'Ananya Roy', 'Target', 'US Activewear'],
      ['Priya Nair', 'Deepak Iyer', 'Ananya Roy', 'H&M', 'North America Denim'],
      ['Priya Nair', 'Deepak Iyer', 'Siddharth Menon', 'Gap Inc.', 'Old Navy Fleece'],
      ['Priya Nair', 'Meera Krishnan', 'Pooja Nair', 'Uniqlo', 'Core Supima Tees'],
      ['Priya Nair', 'Meera Krishnan', 'Pooja Nair', 'Zara', 'Asia Pacific Casual'],
      ['Rohan Kapoor', 'Arjun Malhotra', 'Tanvi Desai', 'Mango', 'Mediterranean Linen'],
      ['Rohan Kapoor', 'Arjun Malhotra', 'Tanvi Desai', 'Marks & Spencer', 'Menswear Polos'],
      ['Rohan Kapoor', 'Arjun Malhotra', 'Kabir Bedi', 'Decathlon', 'Performance Mesh']
    ];

    const paths = baseRows.map((r, idx) => {
      const vals = [];
      for (let i = 0; i < depth; i++) {
        if (i < 4) vals.push({ name: r[i], notes: i === depth - 1 ? r[4] : '' });
        else vals.push({ name: `${hierarchy[i].name} ${(idx % 3) + 1}`, notes: i === depth - 1 ? r[4] : '' });
      }
      return vals;
    });
    return buildTreeFromPaths(paths, []);
  }

  function buildTreeFromPaths(paths, existingTree = []) {
    const rootList = JSON.parse(JSON.stringify(existingTree));

    const findOrCreate = (list, level, name, notes = '') => {
      const cleanName = String(name || '').trim();
      if (!cleanName) return null;
      const key = cleanName.toLowerCase();
      let node = list.find((item) => item.name.trim().toLowerCase() === key);
      if (!node) {
        node = {
          id: uid('n_'),
          level,
          name: cleanName,
          notes: notes ? String(notes).trim() : '',
          children: []
        };
        list.push(node);
      } else if (notes && !node.notes) {
        node.notes = String(notes).trim();
      }
      return node;
    };

    for (const path of paths) {
      // Find last non-empty index in path
      let lastNonEmpty = -1;
      for (let i = path.length - 1; i >= 0; i--) {
        if (path[i] && String(path[i].name || '').trim()) {
          lastNonEmpty = i;
          break;
        }
      }
      if (lastNonEmpty < 0) continue;

      let currentList = rootList;
      for (let i = 0; i <= lastNonEmpty; i++) {
        const entry = path[i];
        const rawName = entry ? String(entry.name || '').trim() : '';
        const name = rawName || `Unassigned (L${i + 1})`;
        const notes = entry?.notes || '';
        const node = findOrCreate(currentList, i + 1, name, notes);
        currentList = node.children;
      }
    }

    return rootList;
  }

  function findNodeAndParent(tree, targetId, parent = null) {
    for (let i = 0; i < tree.length; i++) {
      const node = tree[i];
      if (node.id === targetId) return { node, parent, index: i, list: tree };
      if (node.children && node.children.length) {
        const found = findNodeAndParent(node.children, targetId, node);
        if (found) return found;
      }
    }
    return null;
  }

  function getBreadcrumb(tree, targetId, path = []) {
    for (const node of tree) {
      const next = [...path, node];
      if (node.id === targetId) return next;
      if (node.children?.length) {
        const found = getBreadcrumb(node.children, targetId, next);
        if (found) return found;
      }
    }
    return null;
  }

  function countDescendantsByLevel(node) {
    const counts = {};
    const walk = (n) => {
      for (const c of n.children || []) {
        counts[c.level] = (counts[c.level] || 0) + 1;
        walk(c);
      }
    };
    walk(node);
    return counts;
  }

  function computeGlobalStats(tree, hierarchy) {
    const counts = new Array(hierarchy.length).fill(0);
    const uniqueLeaves = new Set();
    const leafLevel = hierarchy.length;

    const walk = (nodes) => {
      for (const n of nodes) {
        if (n.level >= 1 && n.level <= hierarchy.length) {
          counts[n.level - 1]++;
          if (n.level === leafLevel) {
            uniqueLeaves.add(n.name.trim().toLowerCase());
          }
        }
        if (n.children?.length) walk(n.children);
      }
    };
    walk(tree);
    return { counts, uniqueLeaves: uniqueLeaves.size };
  }

  /* =========================================================
     Hierarchy Transformation (Rename, Add, Delete, Reorder)
     ========================================================= */
  function countNodesAtLevel(tree, targetLevel) {
    let count = 0;
    const walk = (nodes) => {
      for (const n of nodes) {
        if (n.level === targetLevel) count++;
        if (n.children?.length) walk(n.children);
      }
    };
    walk(tree);
    return count;
  }

  function extractTypedPaths(tree, oldHierarchy) {
    const paths = [];
    const walk = (nodes, currentMap) => {
      for (const n of nodes) {
        const lvlObj = oldHierarchy[n.level - 1];
        const nextMap = { ...currentMap };
        if (lvlObj) {
          nextMap[lvlObj.id] = { name: n.name, notes: n.notes || '' };
        }
        if (!n.children || n.children.length === 0) {
          paths.push(nextMap);
        } else {
          walk(n.children, nextMap);
        }
      }
    };
    walk(tree, {});
    return paths;
  }

  function applyHierarchyToWorkspace(ws, newHierarchy) {
    const oldHierarchy = getHierarchy(ws);
    const cleanNew = cloneHierarchy(newHierarchy);

    const oldIds = oldHierarchy.map((h) => h.id);
    const newIds = cleanNew.map((h) => h.id);
    const sameOrderAndIds =
      oldIds.length === newIds.length &&
      oldIds.every((id, idx) => id === newIds[idx]);

    const onlyAppended =
      newIds.length > oldIds.length &&
      oldIds.every((id, idx) => id === newIds[idx]);

    if (sameOrderAndIds || onlyAppended || ws.tree.length === 0) {
      // Rename or append at end: zero data mutation needed!
      ws.hierarchy = cleanNew;
      return;
    }

    // Reorder or deletion of populated levels: rebuild tree preserving parent-child relationships
    const typedPaths = extractTypedPaths(ws.tree, oldHierarchy);
    const remappedPaths = typedPaths.map((map) =>
      cleanNew.map((lvl) => map[lvl.id] || { name: '', notes: '' })
    );

    ws.hierarchy = cleanNew;
    ws.tree = buildTreeFromPaths(remappedPaths, []);
  }

  /* =========================================================
     Search & Auto-Expansion
     ========================================================= */
  function evaluateSearch() {
    state.matchedIds.clear();
    state.autoExpandedIds.clear();
    const q = state.searchQuery.trim().toLowerCase();
    const ws = activeWorkspace();

    const badge = $('searchMatchBadge');
    const clearBtn = $('btnClearSearch');
    if (clearBtn) clearBtn.classList.toggle('hidden', !q);

    if (!q || !ws) {
      if (badge) badge.classList.add('hidden');
      return;
    }

    const traverse = (nodes, ancestors) => {
      let anyBranchMatch = false;
      for (const node of nodes) {
        const selfMatch =
          node.name.toLowerCase().includes(q) ||
          (node.notes && node.notes.toLowerCase().includes(q));
        if (selfMatch) state.matchedIds.add(node.id);

        const childMatch = node.children?.length
          ? traverse(node.children, [...ancestors, node.id])
          : false;

        if (selfMatch || childMatch) {
          anyBranchMatch = true;
          ancestors.forEach((aid) => state.autoExpandedIds.add(aid));
          if (childMatch) state.autoExpandedIds.add(node.id);
        }
      }
      return anyBranchMatch;
    };

    traverse(ws.tree, []);
    if (badge) {
      badge.textContent = `${state.matchedIds.size} match${state.matchedIds.size === 1 ? '' : 'es'}`;
      badge.classList.remove('hidden');
    }
  }

  function isNodeExpanded(node) {
    if (!node.children || node.children.length === 0) return false;
    if (state.searchQuery.trim() && state.autoExpandedIds.has(node.id)) return true;
    return !state.collapsedIds.has(node.id);
  }

  /* =========================================================
     Rendering Orchestrator
     ========================================================= */
  async function persistActiveWorkspace() {
    const ws = activeWorkspace();
    if (!ws) return;
    ws.updatedAt = new Date().toISOString();
    await Storage.saveWorkspace(ws);
  }

  function renderAll() {
    renderWorkspaceSelect();
    evaluateSearch();

    const ws = activeWorkspace();
    const hierarchy = getHierarchy(ws);
    const tree = ws ? ws.tree : [];

    // Update dynamic UI labels
    const rootLabel = hierarchy[0]?.name || 'Root';
    const leafLabel = hierarchy[hierarchy.length - 1]?.name || 'Leaf';
    $('btnAddRoot').querySelector('span').textContent = `Add ${rootLabel}`;
    $('btnEmptyAdd').textContent = `+ Add ${rootLabel}`;
    $('globalSearchInput').placeholder = `Search ${hierarchy.map((h) => h.name).join(', ')}… ( / )`;
    $('statsHint').innerHTML = `Click any <strong>${escapeHtml(leafLabel)}</strong> for reverse lookup`;

    // Render dynamic stats pills
    const stats = computeGlobalStats(tree, hierarchy);
    const pillsEl = $('legendPills');
    pillsEl.innerHTML = hierarchy.map((lvl, idx) => {
      const count = stats.counts[idx] || 0;
      const isLeaf = idx === hierarchy.length - 1;
      const display = isLeaf && count !== stats.uniqueLeaves
        ? `${stats.uniqueLeaves} (${count} links)`
        : count;
      return `<span class="level-pill lvl-${idx + 1}"><span class="dot"></span>L${idx + 1} ${escapeHtml(lvl.name)}: <strong>${display}</strong></span>`;
    }).join('');

    const isEmpty = tree.length === 0;
    $('emptyState').classList.toggle('hidden', !isEmpty);
    $('mindmapView').classList.toggle('active', !isEmpty && state.view === 'mindmap');
    $('accordionView').classList.toggle('active', !isEmpty && state.view === 'accordion');

    if (!isEmpty) {
      if (state.view === 'mindmap') renderMindMap(tree, hierarchy);
      else renderAccordion(tree, hierarchy);
    }
  }

  function renderWorkspaceSelect() {
    const sel = $('workspaceSelect');
    sel.innerHTML = '';
    for (const ws of state.workspaces) {
      const opt = document.createElement('option');
      opt.value = ws.id;
      opt.textContent = `${ws.name} (${getHierarchy(ws).length}L)`;
      if (ws.id === state.activeWorkspaceId) opt.selected = true;
      sel.appendChild(opt);
    }
    $('btnDeleteWorkspace').disabled = state.workspaces.length <= 1;
  }

  /* =========================================================
     View 1: Dynamic Vertical Mind Map (1..10 Levels)
     ========================================================= */
  function layoutTree(roots) {
    const NODE_W = 220;
    const NODE_H = 68;
    const H_GAP = 22;
    const ROW_STEP = 135;
    const rowY = (level) => 40 + (level - 1) * ROW_STEP;

    const positioned = [];
    const edges = [];
    let cursorX = 40;

    function place(node) {
      const expanded = isNodeExpanded(node);
      const visibleChildren = expanded ? (node.children || []) : [];
      const myY = rowY(node.level);

      let myX;
      if (visibleChildren.length === 0) {
        myX = cursorX;
        cursorX += NODE_W + H_GAP;
      } else {
        const childPositions = visibleChildren.map((c) => place(c));
        const firstX = childPositions[0].x;
        const lastX = childPositions[childPositions.length - 1].x;
        myX = (firstX + lastX) / 2;
        for (const cp of childPositions) {
          edges.push({
            fromId: node.id,
            toId: cp.node.id,
            x1: myX + NODE_W / 2,
            y1: myY + NODE_H,
            x2: cp.x + NODE_W / 2,
            y2: cp.y
          });
        }
      }

      const item = { node, x: myX, y: myY, w: NODE_W, h: NODE_H, expanded };
      positioned.push(item);
      return item;
    }

    for (const root of roots) {
      place(root);
      cursorX += 28;
    }

    const maxX = Math.max(cursorX + 40, 600);
    const maxY = positioned.reduce((m, p) => Math.max(m, p.y + p.h + 60), 400);

    return { positioned, edges, width: maxX, height: maxY };
  }

  function renderMindMap(tree, hierarchy) {
    const { positioned, edges, width, height } = layoutTree(tree);
    const stage = $('mindmapStage');
    const svg = $('mindmapEdges');
    const nodesLayer = $('mindmapNodes');
    const maxDepth = hierarchy.length;

    stage.style.width = `${width}px`;
    stage.style.height = `${height}px`;
    svg.setAttribute('width', width);
    svg.setAttribute('height', height);
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);

    const hasQuery = Boolean(state.searchQuery.trim());

    svg.innerHTML = edges.map((e) => {
      const dy = (e.y2 - e.y1) * 0.5;
      const d = `M ${e.x1} ${e.y1} C ${e.x1} ${e.y1 + dy}, ${e.x2} ${e.y2 - dy}, ${e.x2} ${e.y2}`;
      const isHighlight = hasQuery && (state.matchedIds.has(e.toId) || state.autoExpandedIds.has(e.toId));
      return `<path class="edge-path ${isHighlight ? 'highlight' : ''}" d="${d}" />`;
    }).join('');

    nodesLayer.innerHTML = '';
    const frag = document.createDocumentFragment();

    for (const item of positioned) {
      const { node, x, y, expanded } = item;
      const div = document.createElement('div');
      const isMatch = hasQuery && state.matchedIds.has(node.id);
      const isDim = hasQuery && !isMatch && !state.autoExpandedIds.has(node.id);
      const isLeafLevel = node.level === maxDepth;
      const levelName = getLevelLabel(node.level);

      div.className = `mm-node lvl-${node.level}${isMatch ? ' search-match' : ''}${isDim ? ' search-dim' : ''}`;
      div.style.left = `${x}px`;
      div.style.top = `${y}px`;
      div.dataset.id = node.id;

      const meta = node.notes
        ? escapeHtml(node.notes)
        : (!isLeafLevel
          ? `${(node.children || []).length} direct child${(node.children || []).length === 1 ? '' : 'ren'}`
          : 'Click for reverse lookup');

      const addBtnHtml = !isLeafLevel
        ? `<button class="mm-act-btn add" data-action="add-child" data-id="${node.id}" title="Add ${escapeHtml(getLevelLabel(node.level + 1))}">+</button>`
        : '';

      const collapseBtnHtml = (node.children && node.children.length > 0)
        ? `<button class="mm-collapse-btn" data-action="toggle-branch" data-id="${node.id}" title="${expanded ? 'Collapse' : 'Expand'} branch">${expanded ? '−' : '+'}</button>`
        : '';

      div.innerHTML = `
        <div class="mm-node-top">
          <span class="mm-level-tag">L${node.level} ${escapeHtml(levelName)}</span>
          <div class="mm-node-actions">
            ${addBtnHtml}
            <button class="mm-act-btn edit" data-action="edit" data-id="${node.id}" title="Edit">✎</button>
            <button class="mm-act-btn del" data-action="delete" data-id="${node.id}" title="Delete">🗑</button>
          </div>
        </div>
        <div class="mm-node-title" title="${escapeHtml(node.name)}">${highlightMatch(node.name, state.searchQuery.trim())}</div>
        <div class="mm-node-meta" title="${meta}">${meta}</div>
        ${collapseBtnHtml}
      `;

      frag.appendChild(div);
    }

    nodesLayer.appendChild(frag);
    applyTransform();
  }

  function applyTransform() {
    $('mindmapStage').style.transform = `translate(${state.pan.x}px, ${state.pan.y}px) scale(${state.zoom})`;
    $('zoomLabel').textContent = `${Math.round(state.zoom * 100)}%`;
  }

  function fitMindMapToScreen() {
    const vp = $('mindmapViewport');
    const stage = $('mindmapStage');
    const sw = parseFloat(stage.style.width) || 900;
    const sh = parseFloat(stage.style.height) || 500;
    const vw = vp.clientWidth;
    const vh = vp.clientHeight;
    if (!vw || !vh) return;
    const scale = Math.min(1.1, Math.max(0.25, Math.min((vw - 60) / sw, (vh - 60) / sh)));
    state.zoom = scale;
    state.pan.x = Math.max(20, (vw - sw * scale) / 2);
    state.pan.y = Math.max(20, (vh - sh * scale) / 2);
    applyTransform();
  }

  /* =========================================================
     View 2: Dynamic Collapsible Accordion Tree (1..10 Levels)
     ========================================================= */
  function renderAccordion(tree, hierarchy) {
    const container = $('accordionContainer');
    container.innerHTML = '';
    const q = state.searchQuery.trim();
    const maxDepth = hierarchy.length;

    const buildBranch = (node) => {
      const branch = document.createElement('div');
      branch.className = 'acc-branch';

      const hasChildren = (node.children || []).length > 0;
      const expanded = isNodeExpanded(node);
      const isMatch = q && state.matchedIds.has(node.id);
      const isLeafLevel = node.level === maxDepth;
      const counts = countDescendantsByLevel(node);

      const countParts = [];
      for (let lvl = node.level + 1; lvl <= maxDepth; lvl++) {
        if (counts[lvl]) {
          countParts.push(`${counts[lvl]} ${getLevelLabel(lvl)}`);
        }
      }

      const row = document.createElement('div');
      row.className = `acc-row lvl-${node.level}${isMatch ? ' search-match' : ''}`;
      row.dataset.id = node.id;
      row.dataset.level = node.level;

      row.innerHTML = `
        <div class="acc-left">
          <span class="acc-chevron ${hasChildren ? (expanded ? 'expanded' : '') : 'leaf'}">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
          </span>
          <span class="level-badge lvl-${node.level}">L${node.level} ${escapeHtml(getLevelLabel(node.level))}</span>
          <div class="acc-title-wrap">
            <div class="acc-title">${highlightMatch(node.name, q)}</div>
            ${node.notes ? `<div class="acc-meta">${escapeHtml(node.notes)}</div>` : ''}
          </div>
        </div>
        <div class="acc-right">
          ${countParts.length ? `<span class="acc-counts">${escapeHtml(countParts.join(' • '))}</span>` : ''}
          <div class="acc-actions">
            ${!isLeafLevel ? `<button class="mm-act-btn add" data-action="add-child" data-id="${node.id}" title="Add ${escapeHtml(getLevelLabel(node.level + 1))}">+</button>` : ''}
            <button class="mm-act-btn edit" data-action="edit" data-id="${node.id}" title="Edit">✎</button>
            <button class="mm-act-btn del" data-action="delete" data-id="${node.id}" title="Delete">🗑</button>
          </div>
        </div>
      `;

      branch.appendChild(row);

      if (hasChildren && expanded) {
        const childWrap = document.createElement('div');
        childWrap.className = 'acc-children';
        for (const child of node.children) {
          childWrap.appendChild(buildBranch(child));
        }
        branch.appendChild(childWrap);
      }

      return branch;
    };

    const frag = document.createDocumentFragment();
    for (const root of tree) {
      frag.appendChild(buildBranch(root));
    }
    container.appendChild(frag);
  }

  /* =========================================================
     Dynamic Leaf Reverse Lookup Drawer
     ========================================================= */
  function openLeafReverseLookup(leafName) {
    const ws = activeWorkspace();
    if (!ws) return;
    const hierarchy = getHierarchy(ws);
    const leafLevel = hierarchy.length;
    const targetKey = leafName.trim().toLowerCase();
    const chains = [];

    const walk = (nodes, path) => {
      for (const n of nodes) {
        const next = [...path, n];
        if (n.level === leafLevel && n.name.trim().toLowerCase() === targetKey) {
          chains.push(next);
        }
        if (n.children?.length) walk(n.children, next);
      }
    };
    walk(ws.tree, []);

    const badge = $('drawerLevelBadge');
    badge.className = `level-badge lvl-${leafLevel}`;
    badge.textContent = `L${leafLevel} ${getLevelLabel(leafLevel)} Reverse Lookup`;
    $('drawerBuyerTitle').textContent = leafName;

    const body = $('drawerBody');
    const summaryParts = [];
    for (let i = 0; i < leafLevel - 1; i++) {
      const uniq = new Set(chains.map((c) => c[i]?.name).filter(Boolean)).size;
      summaryParts.push(`<strong>${uniq}</strong> ${escapeHtml(hierarchy[i].name)}`);
    }

    let html = `
      <div class="lookup-summary">
        Linked to ${summaryParts.join(', ') || 'no parent levels'}
        (${chains.length} total path${chains.length === 1 ? '' : 's'}).
      </div>
    `;

    for (const chain of chains) {
      const leafNode = chain[chain.length - 1];
      const stepsHtml = chain.slice(0, -1).map((n) => `
        <div class="chain-step">
          <span class="level-badge lvl-${n.level}">L${n.level} ${escapeHtml(getLevelLabel(n.level))}</span>
          <strong>${escapeHtml(n.name)}</strong>
        </div>
      `).join('');

      const notesHtml = leafNode?.notes
        ? `<div class="chain-step"><span class="level-badge lvl-${leafLevel}">Notes</span> <span>${escapeHtml(leafNode.notes)}</span></div>`
        : '';

      html += `<div class="lookup-chain-card">${stepsHtml}${notesHtml}</div>`;
    }

    body.innerHTML = html;
    $('buyerDrawer').classList.remove('hidden');
    $('buyerDrawer').setAttribute('aria-hidden', 'false');
  }

  function closeBuyerDrawer() {
    $('buyerDrawer').classList.add('hidden');
    $('buyerDrawer').setAttribute('aria-hidden', 'true');
  }

  /* =========================================================
     Custom Hierarchy Builder Modal
     ========================================================= */
  function openHierarchyModal() {
    const ws = activeWorkspace();
    if (!ws) return;
    state.draftHierarchy = cloneHierarchy(getHierarchy(ws));
    $('hierarchyWorkspaceLabel').textContent = `Workspace: ${ws.name}`;
    renderHierarchyBuilderList();
    $('hierarchyModal').classList.remove('hidden');
  }

  function renderHierarchyBuilderList() {
    const listEl = $('hierarchyLevelList');
    const levels = state.draftHierarchy;
    $('btnAddLevel').disabled = levels.length >= MAX_LEVELS;

    listEl.innerHTML = '';
    levels.forEach((lvl, idx) => {
      const row = document.createElement('div');
      row.className = 'hierarchy-row';
      row.draggable = true;
      row.dataset.index = idx;

      row.innerHTML = `
        <span class="drag-handle" title="Drag to reorder">⋮⋮</span>
        <span class="level-badge lvl-${idx + 1}">L${idx + 1}</span>
        <input type="text" class="text-input hierarchy-name-input" value="${escapeHtml(lvl.name)}" maxlength="50" data-index="${idx}" aria-label="Level ${idx + 1} name" />
        <div class="hierarchy-row-actions">
          <button type="button" class="mm-act-btn" data-haction="up" data-index="${idx}" ${idx === 0 ? 'disabled' : ''} title="Move up">↑</button>
          <button type="button" class="mm-act-btn" data-haction="down" data-index="${idx}" ${idx === levels.length - 1 ? 'disabled' : ''} title="Move down">↓</button>
          <button type="button" class="mm-act-btn del" data-haction="delete" data-index="${idx}" ${levels.length <= 1 ? 'disabled' : ''} title="Delete level">🗑</button>
        </div>
      `;

      // Drag and drop reordering
      row.addEventListener('dragstart', (e) => {
        row.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(idx));
      });
      row.addEventListener('dragend', () => {
        row.classList.remove('dragging');
        listEl.querySelectorAll('.hierarchy-row').forEach((r) => r.classList.remove('drag-over'));
      });
      row.addEventListener('dragover', (e) => {
        e.preventDefault();
        row.classList.add('drag-over');
      });
      row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
      row.addEventListener('drop', (e) => {
        e.preventDefault();
        row.classList.remove('drag-over');
        const fromIdx = parseInt(e.dataTransfer.getData('text/plain'), 10);
        const toIdx = idx;
        if (!Number.isNaN(fromIdx) && fromIdx !== toIdx) {
          const [moved] = state.draftHierarchy.splice(fromIdx, 1);
          state.draftHierarchy.splice(toIdx, 0, moved);
          renderHierarchyBuilderList();
        }
      });

      listEl.appendChild(row);
    });
  }

  function handleHierarchyListClick(e) {
    const btn = e.target.closest('[data-haction]');
    if (!btn) return;
    const action = btn.dataset.haction;
    const idx = parseInt(btn.dataset.index, 10);
    const levels = state.draftHierarchy;

    if (action === 'up' && idx > 0) {
      [levels[idx - 1], levels[idx]] = [levels[idx], levels[idx - 1]];
      renderHierarchyBuilderList();
    } else if (action === 'down' && idx < levels.length - 1) {
      [levels[idx + 1], levels[idx]] = [levels[idx], levels[idx + 1]];
      renderHierarchyBuilderList();
    } else if (action === 'delete' && levels.length > 1) {
      const ws = activeWorkspace();
      const targetLvl = levels[idx];
      const oldIdx = ws ? getHierarchy(ws).findIndex((h) => h.id === targetLvl.id) : -1;
      const existingCount = oldIdx >= 0 ? countNodesAtLevel(ws.tree, oldIdx + 1) : 0;

      if (existingCount > 0) {
        openConfirmModal(
          'Delete Populated Level',
          `Level "${targetLvl.name}" has ${existingCount} existing record${existingCount === 1 ? '' : 's'}. Removing it will unlink this level and re-connect child branches on save. Continue?`,
          () => {
            levels.splice(idx, 1);
            renderHierarchyBuilderList();
          }
        );
      } else {
        levels.splice(idx, 1);
        renderHierarchyBuilderList();
      }
    }
  }

  async function saveHierarchyBuilder() {
    const ws = activeWorkspace();
    if (!ws) return;

    // Sync latest input values
    document.querySelectorAll('.hierarchy-name-input').forEach((inp) => {
      const i = parseInt(inp.dataset.index, 10);
      if (state.draftHierarchy[i]) {
        state.draftHierarchy[i].name = inp.value.trim() || `Level ${i + 1}`;
      }
    });

    const oldHierarchy = getHierarchy(ws);
    const newIds = new Set(state.draftHierarchy.map((h) => h.id));
    const removedPopulated = oldHierarchy.filter((h, idx) =>
      !newIds.has(h.id) && countNodesAtLevel(ws.tree, idx + 1) > 0
    );

    const commitSave = async () => {
      applyHierarchyToWorkspace(ws, state.draftHierarchy);
      state.collapsedIds.clear();
      $('hierarchyModal').classList.add('hidden');
      await persistActiveWorkspace();
      renderAll();
      if (state.view === 'mindmap') setTimeout(fitMindMapToScreen, 40);
      showToast(`Saved ${ws.hierarchy.length}-level hierarchy for "${ws.name}"`);
    };

    if (removedPopulated.length > 0) {
      const names = removedPopulated.map((h) => `"${h.name}"`).join(', ');
      openConfirmModal(
        'Confirm Hierarchy Update',
        `Saving will remove populated level(s) ${names}. Child branches will be safely re-linked. Proceed?`,
        commitSave
      );
    } else {
      await commitSave();
    }
  }

  /* =========================================================
     Node & Workspace CRUD Modals
     ========================================================= */
  function openNodeModal(mode, level, parentId = null, nodeId = null) {
    const ws = activeWorkspace();
    if (!ws) return;
    state.nodeModalContext = { mode, level, parentId, nodeId };

    const label = getLevelLabel(level, ws);
    $('nodeModalTitle').textContent = mode === 'add' ? `Add ${label}` : `Edit ${label}`;

    const bcEl = $('nodeParentBreadcrumb');
    if (parentId) {
      const bc = getBreadcrumb(ws.tree, parentId);
      if (bc) {
        bcEl.textContent = 'Path: ' + bc.map((n) => n.name).join(' → ');
        bcEl.classList.remove('hidden');
      } else {
        bcEl.classList.add('hidden');
      }
    } else {
      bcEl.classList.add('hidden');
    }

    if (mode === 'edit' && nodeId) {
      const found = findNodeAndParent(ws.tree, nodeId);
      $('nodeNameInput').value = found ? found.node.name : '';
      $('nodeNotesInput').value = found ? (found.node.notes || '') : '';
    } else {
      $('nodeNameInput').value = '';
      $('nodeNotesInput').value = '';
    }

    $('nodeModal').classList.remove('hidden');
    setTimeout(() => $('nodeNameInput').focus(), 40);
  }

  async function handleNodeFormSubmit(e) {
    e.preventDefault();
    const ws = activeWorkspace();
    const ctx = state.nodeModalContext;
    if (!ws || !ctx) return;

    const name = $('nodeNameInput').value.trim();
    const notes = $('nodeNotesInput').value.trim();
    if (!name) return;

    if (ctx.mode === 'add') {
      const newNode = { id: uid('n_'), level: ctx.level, name, notes, children: [] };
      if (!ctx.parentId) {
        ws.tree.push(newNode);
      } else {
        const found = findNodeAndParent(ws.tree, ctx.parentId);
        if (found) {
          found.node.children = found.node.children || [];
          found.node.children.push(newNode);
          state.collapsedIds.delete(found.node.id);
        }
      }
      showToast(`Added ${getLevelLabel(ctx.level, ws)}: ${name}`);
    } else if (ctx.mode === 'edit') {
      const found = findNodeAndParent(ws.tree, ctx.nodeId);
      if (found) {
        found.node.name = name;
        found.node.notes = notes;
        showToast(`Updated ${name}`);
      }
    }

    $('nodeModal').classList.add('hidden');
    await persistActiveWorkspace();
    renderAll();
  }

  function requestDeleteNode(nodeId) {
    const ws = activeWorkspace();
    if (!ws) return;
    const found = findNodeAndParent(ws.tree, nodeId);
    if (!found) return;

    const childCount = (found.node.children || []).length;
    const msg = childCount > 0
      ? `Delete "${found.node.name}" and its ${childCount} child branch${childCount === 1 ? '' : 'es'}?`
      : `Delete "${found.node.name}"?`;

    openConfirmModal('Delete Node', msg, async () => {
      found.list.splice(found.index, 1);
      await persistActiveWorkspace();
      renderAll();
      showToast(`Deleted "${found.node.name}"`);
    });
  }

  function openConfirmModal(title, message, onConfirm) {
    $('confirmModalTitle').textContent = title;
    $('confirmModalMessage').textContent = message;
    state.confirmCallback = onConfirm;
    $('confirmModal').classList.remove('hidden');
  }

  /* =========================================================
     Dynamic N-Level Excel / CSV Importer & Column Mapper
     ========================================================= */
  function handleFileImport(file) {
    if (!file) return;
    if (typeof XLSX === 'undefined') {
      showToast('SheetJS library is still loading or unavailable offline.');
      return;
    }

    const reader = new FileReader();
    reader.onload = (evt) => {
      try {
        const data = new Uint8Array(evt.target.result);
        const workbook = XLSX.read(data, { type: 'array' });
        if (!workbook.SheetNames.length) {
          showToast('No sheets found in file.');
          return;
        }
        state.importSession = { workbook, sheetName: workbook.SheetNames[0] };
        populateImportModal();
        $('importModal').classList.remove('hidden');
      } catch (err) {
        showToast('Could not parse file: ' + (err.message || 'Invalid format'));
      }
    };
    reader.readAsArrayBuffer(file);
  }

  function matchHeaderForLevel(levelName, headers, fallbackIdx) {
    const clean = levelName.toLowerCase().trim();
    const tokens = clean.split(/\s+/).filter((t) => t.length > 1);
    // 1. Exact match
    let idx = headers.findIndex((h) => h.toLowerCase().trim() === clean);
    if (idx >= 0) return idx;
    // 2. Contains full level name
    idx = headers.findIndex((h) => h.toLowerCase().includes(clean));
    if (idx >= 0) return idx;
    // 3. Token match
    if (tokens.length) {
      idx = headers.findIndex((h) => tokens.every((t) => h.toLowerCase().includes(t)));
      if (idx >= 0) return idx;
      idx = headers.findIndex((h) => tokens.some((t) => h.toLowerCase().includes(t)));
      if (idx >= 0) return idx;
    }
    return fallbackIdx < headers.length ? fallbackIdx : -1;
  }

  function populateImportModal() {
    const sess = state.importSession;
    const ws = activeWorkspace();
    if (!sess || !ws) return;

    const hierarchy = getHierarchy(ws);
    const sheetSel = $('importSheetSelect');
    sheetSel.innerHTML = sess.workbook.SheetNames
      .map((name) => `<option value="${escapeHtml(name)}" ${name === sess.sheetName ? 'selected' : ''}>${escapeHtml(name)}</option>`)
      .join('');

    const sheet = sess.workbook.Sheets[sess.sheetName];
    const aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' })
      .filter((row) => row.some((cell) => String(cell).trim() !== ''));

    if (aoa.length < 2) {
      showToast('Selected sheet needs a header row and at least one data row.');
      return;
    }

    const headers = aoa[0].map((h, i) => String(h).trim() || `Column ${i + 1}`);
    const rows = aoa.slice(1);
    sess.headers = headers;
    sess.rows = rows;

    const mapperGrid = $('mapperGrid');
    mapperGrid.innerHTML = hierarchy.map((lvl, idx) => {
      const matched = matchHeaderForLevel(lvl.name, headers, idx);
      const opts = headers.map((h, i) =>
        `<option value="${i}" ${i === matched ? 'selected' : ''}>${escapeHtml(h)}</option>`
      ).join('');
      const noneOpt = idx === 0 ? '' : `<option value="-1" ${matched === -1 ? 'selected' : ''}>(None)</option>`;
      return `
        <div class="form-group">
          <label for="mapCol_${idx}"><span class="dot lvl-${idx + 1}-dot"></span> Level ${idx + 1}: ${escapeHtml(lvl.name)}</label>
          <select id="mapCol_${idx}" class="select-input map-col-select" data-level-idx="${idx}">${noneOpt}${opts}</select>
        </div>
      `;
    }).join('');

    const previewRows = rows.slice(0, 5);
    $('importPreviewTable').innerHTML = `
      <thead><tr>${headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead>
      <tbody>
        ${previewRows.map((r) => `<tr>${headers.map((_, i) => `<td>${escapeHtml(r[i] ?? '')}</td>`).join('')}</tr>`).join('')}
      </tbody>
    `;
  }

  async function confirmImport() {
    const sess = state.importSession;
    const ws = activeWorkspace();
    if (!sess || !ws) return;

    const hierarchy = getHierarchy(ws);
    const colIndices = hierarchy.map((_, idx) => {
      const el = $(`mapCol_${idx}`);
      return el ? parseInt(el.value, 10) : -1;
    });
    const mode = $('importModeSelect').value;

    const paths = sess.rows
      .map((r) => colIndices.map((colIdx) => ({
        name: colIdx >= 0 && r[colIdx] !== undefined ? String(r[colIdx]).trim() : '',
        notes: ''
      })))
      .filter((path) => path[0] && path[0].name);

    const existing = mode === 'merge' ? ws.tree : [];
    ws.tree = buildTreeFromPaths(paths, existing);
    state.collapsedIds.clear();

    $('importModal').classList.add('hidden');
    await persistActiveWorkspace();
    renderAll();
    if (state.view === 'mindmap') setTimeout(fitMindMapToScreen, 40);
    showToast(`Imported ${paths.length} rows into "${ws.name}"`);
  }

  /* =========================================================
     Dynamic Exports: PNG, PDF, XLSX, Indented CSV, JSON Backup
     ========================================================= */
  function flattenTreeRows(tree, depth) {
    const rows = [];
    const walk = (nodes, currentNames) => {
      for (const n of nodes) {
        const nextNames = [...currentNames, n.name];
        if (!n.children?.length) {
          const padded = [...nextNames];
          while (padded.length < depth) padded.push('');
          padded.push(n.notes || '');
          rows.push(padded);
        } else {
          walk(n.children, nextNames);
        }
      }
    };
    walk(tree, []);
    return rows;
  }

  function exportXlsx() {
    const ws = activeWorkspace();
    if (!ws || !ws.tree.length) return showToast('Nothing to export yet.');
    if (typeof XLSX === 'undefined') return showToast('SheetJS unavailable.');

    const hierarchy = getHierarchy(ws);
    const headers = [...hierarchy.map((h) => h.name), 'Notes'];
    const rows = flattenTreeRows(ws.tree, hierarchy.length);
    const sheetData = [headers, ...rows];

    const wb = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet(sheetData);
    sheet['!cols'] = headers.map(() => ({ wch: 22 }));
    XLSX.utils.book_append_sheet(wb, sheet, 'Hierarchy');
    XLSX.writeFile(wb, `${ws.name.replace(/[^a-z0-9_-]+/gi, '_')}_hierarchy.xlsx`);
    showToast('Exported .xlsx workbook');
  }

  function exportIndentedCsv() {
    const ws = activeWorkspace();
    if (!ws || !ws.tree.length) return showToast('Nothing to export yet.');

    const hierarchy = getHierarchy(ws);
    const csvCell = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
    const headers = ['Level', 'Hierarchy Tree', ...hierarchy.map((h) => h.name), 'Notes'];
    const lines = [headers.map(csvCell).join(',')];

    const walk = (nodes, ancestorNames) => {
      for (const n of nodes) {
        const lvlLabel = `L${n.level} ${getLevelLabel(n.level, ws)}`;
        const indented = `${'  '.repeat(n.level - 1)}${n.name}`;
        const cols = new Array(hierarchy.length).fill('');
        ancestorNames.forEach((name, i) => { cols[i] = name; });
        cols[n.level - 1] = n.name;
        lines.push([lvlLabel, indented, ...cols, n.notes || ''].map(csvCell).join(','));
        if (n.children?.length) walk(n.children, [...ancestorNames, n.name]);
      }
    };
    walk(ws.tree, []);

    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    triggerDownload(blob, `${ws.name.replace(/[^a-z0-9_-]+/gi, '_')}_indented.csv`);
    showToast('Exported indented CSV');
  }

  function exportJsonBackup() {
    const payload = {
      app: 'MerchMap PWA',
      version: 2,
      exportedAt: new Date().toISOString(),
      activeWorkspaceId: state.activeWorkspaceId,
      workspaces: state.workspaces
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    triggerDownload(blob, `merchmap_backup_${new Date().toISOString().slice(0, 10)}.json`);
    showToast('Backup .json downloaded');
  }

  function restoreJsonBackup(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (evt) => {
      try {
        const parsed = JSON.parse(evt.target.result);
        const list = Array.isArray(parsed.workspaces) ? parsed.workspaces : (Array.isArray(parsed) ? parsed : null);
        if (!list || !list.length) {
          showToast('Invalid backup JSON format.');
          return;
        }
        for (const rawWs of list) {
          if (rawWs.id && rawWs.name && Array.isArray(rawWs.tree)) {
            await Storage.saveWorkspace(migrateWorkspace(rawWs));
          }
        }
        state.workspaces = (await Storage.getAllWorkspaces()).map(migrateWorkspace);
        state.activeWorkspaceId = parsed.activeWorkspaceId || state.workspaces[0].id;
        Storage.setActiveId(state.activeWorkspaceId);
        renderAll();
        showToast(`Restored ${list.length} workspace(s)`);
      } catch (_err) {
        showToast('Could not parse JSON backup file.');
      }
    };
    reader.readAsText(file);
  }

  async function exportMindMapImage(type) {
    const ws = activeWorkspace();
    if (!ws || !ws.tree.length) return showToast('Nothing to export.');
    if (typeof html2canvas === 'undefined') return showToast('html2canvas is unavailable offline.');

    const stage = $('mindmapStage');
    const prevTransform = stage.style.transform;
    stage.style.transform = 'translate(0px, 0px) scale(1)';

    try {
      const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg-app').trim() || '#f8fafc';
      const canvas = await html2canvas(stage, { backgroundColor: bg, scale: 2, useCORS: true });

      const fileBase = ws.name.replace(/[^a-z0-9_-]+/gi, '_');
      if (type === 'png') {
        const link = document.createElement('a');
        link.download = `${fileBase}_mindmap.png`;
        link.href = canvas.toDataURL('image/png');
        link.click();
        showToast('Exported Mind Map PNG');
      } else if (type === 'pdf') {
        if (typeof window.jspdf === 'undefined') return showToast('jsPDF is unavailable offline.');
        const { jsPDF } = window.jspdf;
        const imgData = canvas.toDataURL('image/png');
        const orientation = canvas.width >= canvas.height ? 'l' : 'p';
        const pdf = new jsPDF({ orientation, unit: 'px', format: [canvas.width / 2, canvas.height / 2] });
        pdf.addImage(imgData, 'PNG', 0, 0, canvas.width / 2, canvas.height / 2);
        pdf.save(`${fileBase}_mindmap.pdf`);
        showToast('Exported Mind Map PDF');
      }
    } finally {
      stage.style.transform = prevTransform;
    }
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /* =========================================================
     Theme, Network Status & PWA Install / Service Worker
     ========================================================= */
  function initTheme() {
    let saved = 'light';
    try {
      saved = localStorage.getItem(LS_THEME_KEY) ||
        (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    } catch (_e) { /* ignore */ }
    applyTheme(saved);
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    $('iconSun').classList.toggle('hidden', theme === 'light');
    $('iconMoon').classList.toggle('hidden', theme === 'dark');
    try { localStorage.setItem(LS_THEME_KEY, theme); } catch (_e) { /* ignore */ }
  }

  function updateNetworkPill() {
    const pill = $('networkStatusPill');
    const online = navigator.onLine;
    pill.textContent = online ? 'Online • Local DB' : 'Offline • Ready';
    pill.classList.toggle('offline', !online);
  }

  function registerPWA() {
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('./service-worker.js').catch(() => {});
    }

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredPrompt = e;
      $('btnInstallApp').classList.remove('hidden');
    });

    $('btnInstallApp').addEventListener('click', async () => {
      if (!state.deferredPrompt) return;
      state.deferredPrompt.prompt();
      await state.deferredPrompt.userChoice;
      state.deferredPrompt = null;
      $('btnInstallApp').classList.add('hidden');
    });

    window.addEventListener('appinstalled', () => {
      $('btnInstallApp').classList.add('hidden');
      showToast('MerchMap installed!');
    });
  }

  /* =========================================================
     Event Binding
     ========================================================= */
  function bindEvents() {
    $('btnThemeToggle').addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      applyTheme(next);
    });
    window.addEventListener('online', updateNetworkPill);
    window.addEventListener('offline', updateNetworkPill);

    $('btnViewMindMap').addEventListener('click', () => switchView('mindmap'));
    $('btnViewAccordion').addEventListener('click', () => switchView('accordion'));

    $('globalSearchInput').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderAll();
    });
    $('btnClearSearch').addEventListener('click', () => {
      state.searchQuery = '';
      $('globalSearchInput').value = '';
      renderAll();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'SELECT') {
        e.preventDefault();
        $('globalSearchInput').focus();
      } else if (e.key === 'Escape') {
        closeBuyerDrawer();
        document.querySelectorAll('.modal').forEach((m) => m.classList.add('hidden'));
        $('dataMenu').classList.add('hidden');
      }
    });

    // Workspaces
    $('workspaceSelect').addEventListener('change', (e) => {
      state.activeWorkspaceId = e.target.value;
      Storage.setActiveId(state.activeWorkspaceId);
      state.collapsedIds.clear();
      renderAll();
      if (state.view === 'mindmap') setTimeout(fitMindMapToScreen, 40);
    });

    $('btnNewWorkspace').addEventListener('click', () => {
      state.workspaceModalMode = 'create';
      $('workspaceModalTitle').textContent = 'Create New Workspace';
      $('workspaceNameInput').value = '';
      $('workspaceModal').classList.remove('hidden');
      setTimeout(() => $('workspaceNameInput').focus(), 40);
    });

    $('btnRenameWorkspace').addEventListener('click', () => {
      const ws = activeWorkspace();
      if (!ws) return;
      state.workspaceModalMode = 'rename';
      $('workspaceModalTitle').textContent = 'Rename Workspace';
      $('workspaceNameInput').value = ws.name;
      $('workspaceModal').classList.remove('hidden');
      setTimeout(() => $('workspaceNameInput').focus(), 40);
    });

    $('workspaceForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = $('workspaceNameInput').value.trim();
      if (!name) return;

      if (state.workspaceModalMode === 'create') {
        const ws = {
          id: uid('ws_'),
          name,
          hierarchy: cloneHierarchy(DEFAULT_HIERARCHY),
          tree: [],
          updatedAt: new Date().toISOString()
        };
        state.workspaces.push(ws);
        state.activeWorkspaceId = ws.id;
        Storage.setActiveId(ws.id);
        await Storage.saveWorkspace(ws);
        showToast(`Created workspace "${name}"`);
      } else {
        const ws = activeWorkspace();
        if (ws) {
          ws.name = name;
          await persistActiveWorkspace();
          showToast(`Renamed to "${name}"`);
        }
      }
      $('workspaceModal').classList.add('hidden');
      renderAll();
    });

    $('btnDeleteWorkspace').addEventListener('click', () => {
      const ws = activeWorkspace();
      if (!ws || state.workspaces.length <= 1) return;
      openConfirmModal('Delete Workspace', `Permanently delete "${ws.name}"?`, async () => {
        await Storage.deleteWorkspace(ws.id);
        state.workspaces = state.workspaces.filter((w) => w.id !== ws.id);
        state.activeWorkspaceId = state.workspaces[0].id;
        Storage.setActiveId(state.activeWorkspaceId);
        renderAll();
        showToast(`Deleted "${ws.name}"`);
      });
    });

    // Hierarchy Builder
    $('btnHierarchySettings').addEventListener('click', openHierarchyModal);
    $('hierarchyLevelList').addEventListener('click', handleHierarchyListClick);
    $('hierarchyLevelList').addEventListener('input', (e) => {
      if (e.target.classList.contains('hierarchy-name-input')) {
        const i = parseInt(e.target.dataset.index, 10);
        if (state.draftHierarchy[i]) state.draftHierarchy[i].name = e.target.value;
      }
    });
    $('btnAddLevel').addEventListener('click', () => {
      if (state.draftHierarchy.length >= MAX_LEVELS) return;
      const nextNum = state.draftHierarchy.length + 1;
      state.draftHierarchy.push({ id: uid('lvl_'), name: `Level ${nextNum}`, order: nextNum });
      renderHierarchyBuilderList();
    });
    $('btnResetHierarchy').addEventListener('click', () => {
      const ws = activeWorkspace();
      const hasData = ws && ws.tree.length > 0;
      const doReset = () => {
        state.draftHierarchy = cloneHierarchy(DEFAULT_HIERARCHY);
        renderHierarchyBuilderList();
      };
      if (hasData && state.draftHierarchy.length !== DEFAULT_HIERARCHY.length) {
        openConfirmModal(
          'Reset to Default Hierarchy',
          'Resetting to the default 4 levels may re-link or trim deeper records when saved. Continue?',
          doReset
        );
      } else {
        doReset();
      }
    });
    $('btnSaveHierarchy').addEventListener('click', saveHierarchyBuilder);

    // Sample Data & Add Root
    const loadSample = async () => {
      const ws = activeWorkspace();
      if (!ws) return;
      ws.tree = createSampleTree(getHierarchy(ws));
      state.collapsedIds.clear();
      await persistActiveWorkspace();
      renderAll();
      if (state.view === 'mindmap') setTimeout(fitMindMapToScreen, 40);
      showToast(`Loaded sample data for "${ws.name}"`);
    };
    $('btnLoadSample').addEventListener('click', loadSample);
    $('btnEmptySample').addEventListener('click', loadSample);

    $('btnAddRoot').addEventListener('click', () => openNodeModal('add', 1));
    $('btnEmptyAdd').addEventListener('click', () => openNodeModal('add', 1));

    // File Import & Drag-Drop
    $('btnImportFile').addEventListener('click', () => $('fileInput').click());
    $('btnEmptyImport').addEventListener('click', () => $('fileInput').click());
    $('fileInput').addEventListener('change', (e) => {
      if (e.target.files[0]) handleFileImport(e.target.files[0]);
      e.target.value = '';
    });

    let dragCounter = 0;
    document.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragCounter++;
      $('dropOverlay').classList.remove('hidden');
    });
    document.addEventListener('dragleave', () => {
      dragCounter--;
      if (dragCounter <= 0) {
        dragCounter = 0;
        $('dropOverlay').classList.add('hidden');
      }
    });
    document.addEventListener('dragover', (e) => e.preventDefault());
    document.addEventListener('drop', (e) => {
      e.preventDefault();
      dragCounter = 0;
      $('dropOverlay').classList.add('hidden');
      const file = e.dataTransfer?.files?.[0];
      if (file) handleFileImport(file);
    });

    $('importSheetSelect').addEventListener('change', (e) => {
      if (!state.importSession) return;
      state.importSession.sheetName = e.target.value;
      populateImportModal();
    });
    $('btnConfirmImport').addEventListener('click', confirmImport);

    // Data Export / Backup Menu
    $('btnDataMenu').addEventListener('click', (e) => {
      e.stopPropagation();
      $('dataMenu').classList.toggle('hidden');
    });
    document.addEventListener('click', () => $('dataMenu').classList.add('hidden'));
    $('btnExportXlsx').addEventListener('click', exportXlsx);
    $('btnExportCsv').addEventListener('click', exportIndentedCsv);
    $('btnExportJson').addEventListener('click', exportJsonBackup);
    $('btnRestoreJson').addEventListener('click', () => $('jsonRestoreInput').click());
    $('jsonRestoreInput').addEventListener('change', (e) => {
      if (e.target.files[0]) restoreJsonBackup(e.target.files[0]);
      e.target.value = '';
    });

    // Mind Map Controls & Pan/Zoom
    $('btnZoomIn').addEventListener('click', () => {
      state.zoom = Math.min(2, +(state.zoom + 0.15).toFixed(2));
      applyTransform();
    });
    $('btnZoomOut').addEventListener('click', () => {
      state.zoom = Math.max(0.25, +(state.zoom - 0.15).toFixed(2));
      applyTransform();
    });
    $('btnFitScreen').addEventListener('click', fitMindMapToScreen);
    $('btnExportPng').addEventListener('click', () => exportMindMapImage('png'));
    $('btnExportPdf').addEventListener('click', () => exportMindMapImage('pdf'));

    const expandAll = () => { state.collapsedIds.clear(); renderAll(); };
    const collapseAll = () => {
      const ws = activeWorkspace();
      if (!ws) return;
      const walk = (nodes) => {
        for (const n of nodes) {
          if (n.children?.length) {
            state.collapsedIds.add(n.id);
            walk(n.children);
          }
        }
      };
      walk(ws.tree);
      renderAll();
    };

    $('btnMapExpandAll').addEventListener('click', expandAll);
    $('btnMapCollapseAll').addEventListener('click', collapseAll);
    $('btnAccExpandAll').addEventListener('click', expandAll);
    $('btnAccCollapseAll').addEventListener('click', collapseAll);

    const vp = $('mindmapViewport');
    vp.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = vp.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const delta = e.deltaY < 0 ? 1.1 : 0.9;
      const nextZoom = Math.min(2.2, Math.max(0.25, state.zoom * delta));
      const ratio = nextZoom / state.zoom;
      state.pan.x = mx - (mx - state.pan.x) * ratio;
      state.pan.y = my - (my - state.pan.y) * ratio;
      state.zoom = nextZoom;
      applyTransform();
    }, { passive: false });

    vp.addEventListener('mousedown', (e) => {
      if (e.target.closest('.mm-node')) return;
      state.isPanning = true;
      vp.classList.add('grabbing');
      state.panStart = { x: e.clientX - state.pan.x, y: e.clientY - state.pan.y };
    });

    window.addEventListener('mousemove', (e) => {
      if (!state.isPanning) return;
      state.pan.x = e.clientX - state.panStart.x;
      state.pan.y = e.clientY - state.panStart.y;
      applyTransform();
    });

    window.addEventListener('mouseup', () => {
      state.isPanning = false;
      vp.classList.remove('grabbing');
    });

    vp.addEventListener('touchstart', (e) => {
      if (e.target.closest('button')) return;
      if (e.touches.length === 1) {
        state.isPanning = true;
        state.panStart = { x: e.touches[0].clientX - state.pan.x, y: e.touches[0].clientY - state.pan.y };
      } else if (e.touches.length === 2) {
        state.isPanning = false;
        state.pinchDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
      }
    }, { passive: true });

    vp.addEventListener('touchmove', (e) => {
      if (e.touches.length === 1 && state.isPanning) {
        state.pan.x = e.touches[0].clientX - state.panStart.x;
        state.pan.y = e.touches[0].clientY - state.panStart.y;
        applyTransform();
      } else if (e.touches.length === 2 && state.pinchDist) {
        const dist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        const factor = dist / state.pinchDist;
        state.zoom = Math.min(2.2, Math.max(0.25, state.zoom * factor));
        state.pinchDist = dist;
        applyTransform();
      }
    }, { passive: true });

    vp.addEventListener('touchend', () => {
      state.isPanning = false;
      state.pinchDist = null;
    });

    // Delegated Node Clicks
    const handleNodeAction = (e) => {
      const btn = e.target.closest('[data-action]');
      const ws = activeWorkspace();
      if (!ws) return;
      const maxDepth = getHierarchy(ws).length;

      if (btn) {
        e.stopPropagation();
        const action = btn.dataset.action;
        const id = btn.dataset.id;
        const found = findNodeAndParent(ws.tree, id);
        if (!found) return;

        if (action === 'toggle-branch') {
          if (state.collapsedIds.has(id)) state.collapsedIds.delete(id);
          else state.collapsedIds.add(id);
          renderAll();
        } else if (action === 'add-child' && found.node.level < maxDepth) {
          openNodeModal('add', found.node.level + 1, id);
        } else if (action === 'edit') {
          openNodeModal('edit', found.node.level, found.parent?.id || null, id);
        } else if (action === 'delete') {
          requestDeleteNode(id);
        }
        return;
      }

      const card = e.target.closest('.mm-node, .acc-row');
      if (!card) return;
      const found = findNodeAndParent(ws.tree, card.dataset.id);
      if (!found) return;

      if (found.node.level === maxDepth) {
        openLeafReverseLookup(found.node.name);
      } else if (card.classList.contains('acc-row') && found.node.children?.length) {
        if (state.collapsedIds.has(found.node.id)) state.collapsedIds.delete(found.node.id);
        else state.collapsedIds.add(found.node.id);
        renderAll();
      }
    };

    $('mindmapNodes').addEventListener('click', handleNodeAction);
    $('accordionContainer').addEventListener('click', handleNodeAction);

    // Modals & Drawer Close
    $('btnCloseDrawer').addEventListener('click', closeBuyerDrawer);
    $('drawerBackdrop').addEventListener('click', closeBuyerDrawer);

    document.querySelectorAll('.modal-close').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.close;
        if (target) $(target).classList.add('hidden');
      });
    });

    document.querySelectorAll('.modal-backdrop').forEach((bd) => {
      bd.addEventListener('click', () => {
        bd.closest('.modal').classList.add('hidden');
      });
    });

    $('nodeForm').addEventListener('submit', handleNodeFormSubmit);
    $('btnConfirmAction').addEventListener('click', async () => {
      $('confirmModal').classList.add('hidden');
      if (state.confirmCallback) {
        await state.confirmCallback();
        state.confirmCallback = null;
      }
    });
  }

  function switchView(view) {
    state.view = view;
    $('btnViewMindMap').classList.toggle('active', view === 'mindmap');
    $('btnViewMindMap').setAttribute('aria-selected', view === 'mindmap');
    $('btnViewAccordion').classList.toggle('active', view === 'accordion');
    $('btnViewAccordion').setAttribute('aria-selected', view === 'accordion');
    renderAll();
    if (view === 'mindmap') setTimeout(fitMindMapToScreen, 40);
  }

  /* =========================================================
     Bootstrap
     ========================================================= */
  async function init() {
    initTheme();
    updateNetworkPill();
    registerPWA();
    await Storage.init();

    let list = (await Storage.getAllWorkspaces()).map(migrateWorkspace);
    if (!list.length) {
      const defaultH = cloneHierarchy(DEFAULT_HIERARCHY);
      const defaultWs = migrateWorkspace({
        id: uid('ws_'),
        name: 'Default Board',
        hierarchy: defaultH,
        tree: createSampleTree(defaultH),
        updatedAt: new Date().toISOString()
      });
      await Storage.saveWorkspace(defaultWs);
      list = [defaultWs];
    } else {
      // Persist any migrated legacy workspaces safely
      for (const ws of list) {
        await Storage.saveWorkspace(ws);
      }
    }

    state.workspaces = list;
    const savedActive = Storage.getActiveId();
    state.activeWorkspaceId = list.some((w) => w.id === savedActive)
      ? savedActive
      : list[0].id;

    if (window.innerWidth < 720) {
      state.view = 'accordion';
      $('btnViewMindMap').classList.remove('active');
      $('btnViewAccordion').classList.add('active');
    }

    bindEvents();
    renderAll();
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }
})();
