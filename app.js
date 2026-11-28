(() => {
  'use strict';

  const LEVEL_META = {
    1: { label: 'Sales Person', short: 'L1 Sales', color: '#059669' },
    2: { label: 'Merchant Head', short: 'L2 Head', color: '#2563eb' },
    3: { label: 'Merchant', short: 'L3 Merch', color: '#7c3aed' },
    4: { label: 'Buyer', short: 'L4 Buyer', color: '#d97706' }
  };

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
      if (!('indexedDB' in window)) {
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
        } catch (_e) {
          /* ignore quota errors in restricted mode */
        }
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
    importSession: null, // { workbook, sheetName, headers, rows }
    nodeModalContext: null, // { mode: 'add'|'edit', level, parentId, nodeId }
    workspaceModalMode: 'create', // 'create' | 'rename'
    confirmCallback: null
  };

  /* =========================================================
     DOM Helpers & Utilities
     ========================================================= */
  const $ = (id) => document.getElementById(id);

  function uid() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      return crypto.randomUUID();
    }
    return 'n_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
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
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, 3200);
  }

  function activeWorkspace() {
    return state.workspaces.find((w) => w.id === state.activeWorkspaceId) || null;
  }

  /* =========================================================
     Tree Normalization & Sample Data
     ========================================================= */
  function createSampleTree() {
    const rows = [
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
    return buildTreeFromRows(rows.map((r) => ({
      l1: r[0], l2: r[1], l3: r[2], l4: r[3], notes: r[4]
    })));
  }

  function buildTreeFromRows(records, existingTree = []) {
    const rootList = JSON.parse(JSON.stringify(existingTree));

    const findOrCreate = (list, level, name, notes = '') => {
      const cleanName = String(name || '').trim();
      if (!cleanName) return null;
      const key = cleanName.toLowerCase();
      let node = list.find((item) => item.name.trim().toLowerCase() === key);
      if (!node) {
        node = {
          id: uid(),
          level,
          name: cleanName,
          notes: notes ? String(notes).trim() : '',
          children: []
        };
        list.push(node);
      } else if (notes && !node.notes && level === 4) {
        node.notes = String(notes).trim();
      }
      return node;
    };

    for (const rec of records) {
      const n1 = rec.l1 ? findOrCreate(rootList, 1, rec.l1) : null;
      if (!n1) continue;

      if (rec.l2) {
        const n2 = findOrCreate(n1.children, 2, rec.l2);
        if (n2 && rec.l3) {
          const n3 = findOrCreate(n2.children, 3, rec.l3);
          if (n3 && rec.l4) {
            findOrCreate(n3.children, 4, rec.l4, rec.notes);
          }
        } else if (n2 && !rec.l3 && rec.l4) {
          // If Merchant is blank but Buyer exists, attach under an "(Unassigned Merchant)" node
          const n3 = findOrCreate(n2.children, 3, 'Unassigned Merchant');
          findOrCreate(n3.children, 4, rec.l4, rec.notes);
        }
      } else if (rec.l3 || rec.l4) {
        const n2 = findOrCreate(n1.children, 2, 'Unassigned Head');
        const n3 = findOrCreate(n2.children, 3, rec.l3 || 'Unassigned Merchant');
        if (rec.l4) findOrCreate(n3.children, 4, rec.l4, rec.notes);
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

  function countDescendants(node) {
    let heads = 0;
    let merchants = 0;
    let buyers = 0;
    const walk = (n) => {
      for (const c of n.children || []) {
        if (c.level === 2) heads++;
        else if (c.level === 3) merchants++;
        else if (c.level === 4) buyers++;
        walk(c);
      }
    };
    walk(node);
    return { heads, merchants, buyers };
  }

  function computeGlobalStats(tree) {
    let l1 = 0, l2 = 0, l3 = 0, l4 = 0;
    const uniqueBuyers = new Set();
    const walk = (nodes) => {
      for (const n of nodes) {
        if (n.level === 1) l1++;
        else if (n.level === 2) l2++;
        else if (n.level === 3) l3++;
        else if (n.level === 4) {
          l4++;
          uniqueBuyers.add(n.name.trim().toLowerCase());
        }
        if (n.children?.length) walk(n.children);
      }
    };
    walk(tree);
    return { l1, l2, l3, l4, uniqueBuyers: uniqueBuyers.size };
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
    clearBtn.classList.toggle('hidden', !q);

    if (!q || !ws) {
      badge.classList.add('hidden');
      return;
    }

    const traverse = (nodes, ancestors) => {
      let anyBranchMatch = false;
      for (const node of nodes) {
        const selfMatch =
          node.name.toLowerCase().includes(q) ||
          (node.notes && node.notes.toLowerCase().includes(q));
        if (selfMatch) {
          state.matchedIds.add(node.id);
        }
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
    badge.textContent = `${state.matchedIds.size} match${state.matchedIds.size === 1 ? '' : 'es'}`;
    badge.classList.remove('hidden');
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
    const tree = ws ? ws.tree : [];
    const stats = computeGlobalStats(tree);

    $('statL1').textContent = stats.l1;
    $('statL2').textContent = stats.l2;
    $('statL3').textContent = stats.l3;
    $('statL4').textContent = stats.l4 === stats.uniqueBuyers
      ? stats.l4
      : `${stats.uniqueBuyers} (${stats.l4} links)`;

    const isEmpty = tree.length === 0;
    $('emptyState').classList.toggle('hidden', !isEmpty);
    $('mindmapView').classList.toggle('active', !isEmpty && state.view === 'mindmap');
    $('accordionView').classList.toggle('active', !isEmpty && state.view === 'accordion');

    if (!isEmpty) {
      if (state.view === 'mindmap') renderMindMap(tree);
      else renderAccordion(tree);
    }
  }

  function renderWorkspaceSelect() {
    const sel = $('workspaceSelect');
    sel.innerHTML = '';
    for (const ws of state.workspaces) {
      const opt = document.createElement('option');
      opt.value = ws.id;
      opt.textContent = ws.name;
      if (ws.id === state.activeWorkspaceId) opt.selected = true;
      sel.appendChild(opt);
    }
    $('btnDeleteWorkspace').disabled = state.workspaces.length <= 1;
  }

  /* =========================================================
     View 1: Interactive SVG + HTML Mind Map
     ========================================================= */
  function layoutTree(roots) {
    const ROW_Y = { 1: 40, 2: 175, 3: 310, 4: 445 };
    const NODE_W = 220;
    const NODE_H = 68;
    const H_GAP = 22;

    const positioned = [];
    const edges = [];
    let cursorX = 40;

    function place(node) {
      const expanded = isNodeExpanded(node);
      const visibleChildren = expanded ? (node.children || []) : [];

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
            y1: ROW_Y[node.level] + NODE_H,
            x2: cp.x + NODE_W / 2,
            y2: ROW_Y[cp.node.level]
          });
        }
      }

      const item = { node, x: myX, y: ROW_Y[node.level], w: NODE_W, h: NODE_H, expanded };
      positioned.push(item);
      return item;
    }

    for (const root of roots) {
      place(root);
      cursorX += 28; // extra breathing room between Sales Person branches
    }

    const maxX = Math.max(cursorX + 40, 600);
    const maxY = positioned.reduce((m, p) => Math.max(m, p.y + p.h + 60), 400);

    return { positioned, edges, width: maxX, height: maxY };
  }

  function renderMindMap(tree) {
    const { positioned, edges, width, height } = layoutTree(tree);
    const stage = $('mindmapStage');
    const svg = $('mindmapEdges');
    const nodesLayer = $('mindmapNodes');

    stage.style.width = `${width}px`;
    stage.style.height = `${height}px`;
    svg.setAttribute('width', width);
    svg.setAttribute('height', height);
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);

    const hasQuery = Boolean(state.searchQuery.trim());

    // Render Vertical SVG Bezier Edges
    svg.innerHTML = edges.map((e) => {
      const dy = (e.y2 - e.y1) * 0.5;
      const d = `M ${e.x1} ${e.y1} C ${e.x1} ${e.y1 + dy}, ${e.x2} ${e.y2 - dy}, ${e.x2} ${e.y2}`;
      const isHighlight = hasQuery && (state.matchedIds.has(e.toId) || state.autoExpandedIds.has(e.toId));
      return `<path class="edge-path ${isHighlight ? 'highlight' : ''}" d="${d}" />`;
    }).join('');

    // Render Nodes
    nodesLayer.innerHTML = '';
    const frag = document.createDocumentFragment();

    for (const item of positioned) {
      const { node, x, y, expanded } = item;
      const div = document.createElement('div');
      const isMatch = hasQuery && state.matchedIds.has(node.id);
      const isDim = hasQuery && !isMatch && !state.autoExpandedIds.has(node.id);

      div.className = `mm-node lvl-${node.level}${isMatch ? ' search-match' : ''}${isDim ? ' search-dim' : ''}`;
      div.style.left = `${x}px`;
      div.style.top = `${y}px`;
      div.dataset.id = node.id;

      const meta = node.notes
        ? escapeHtml(node.notes)
        : (node.level < 4
          ? `${(node.children || []).length} direct child${(node.children || []).length === 1 ? '' : 'ren'}`
          : 'Click for reverse lookup');

      const addBtnHtml = node.level < 4
        ? `<button class="mm-act-btn add" data-action="add-child" data-id="${node.id}" title="Add ${LEVEL_META[node.level + 1].label}">+</button>`
        : '';

      const collapseBtnHtml = (node.children && node.children.length > 0)
        ? `<button class="mm-collapse-btn" data-action="toggle-branch" data-id="${node.id}" title="${expanded ? 'Collapse' : 'Expand'} branch">${expanded ? '−' : '+'}</button>`
        : '';

      div.innerHTML = `
        <div class="mm-node-top">
          <span class="mm-level-tag">${LEVEL_META[node.level].short}</span>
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
     View 2: Mobile-First Collapsible Accordion Tree
     ========================================================= */
  function renderAccordion(tree) {
    const container = $('accordionContainer');
    container.innerHTML = '';
    const q = state.searchQuery.trim();

    const buildBranch = (node) => {
      const branch = document.createElement('div');
      branch.className = 'acc-branch';

      const hasChildren = (node.children || []).length > 0;
      const expanded = isNodeExpanded(node);
      const isMatch = q && state.matchedIds.has(node.id);
      const counts = countDescendants(node);

      const countParts = [];
      if (node.level === 1 && counts.heads) countParts.push(`${counts.heads} Head${counts.heads === 1 ? '' : 's'}`);
      if (node.level <= 2 && counts.merchants) countParts.push(`${counts.merchants} Merch`);
      if (node.level <= 3 && counts.buyers) countParts.push(`${counts.buyers} Buyer${counts.buyers === 1 ? '' : 's'}`);

      const row = document.createElement('div');
      row.className = `acc-row lvl-${node.level}${isMatch ? ' search-match' : ''}`;
      row.dataset.id = node.id;
      row.dataset.level = node.level;

      row.innerHTML = `
        <div class="acc-left">
          <span class="acc-chevron ${hasChildren ? (expanded ? 'expanded' : '') : 'leaf'}">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
          </span>
          <span class="level-badge lvl-${node.level}">${LEVEL_META[node.level].short}</span>
          <div class="acc-title-wrap">
            <div class="acc-title">${highlightMatch(node.name, q)}</div>
            ${node.notes ? `<div class="acc-meta">${escapeHtml(node.notes)}</div>` : ''}
          </div>
        </div>
        <div class="acc-right">
          ${countParts.length ? `<span class="acc-counts">${countParts.join(' • ')}</span>` : ''}
          <div class="acc-actions">
            ${node.level < 4 ? `<button class="mm-act-btn add" data-action="add-child" data-id="${node.id}" title="Add ${LEVEL_META[node.level + 1].label}">+</button>` : ''}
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
     Buyer Reverse Lookup Drawer
     ========================================================= */
  function openBuyerReverseLookup(buyerName) {
    const ws = activeWorkspace();
    if (!ws) return;
    const targetKey = buyerName.trim().toLowerCase();
    const chains = [];

    for (const l1 of ws.tree) {
      for (const l2 of l1.children || []) {
        for (const l3 of l2.children || []) {
          for (const l4 of l3.children || []) {
            if (l4.name.trim().toLowerCase() === targetKey) {
              chains.push({ l1, l2, l3, l4 });
            }
          }
        }
      }
    }

    $('drawerBuyerTitle').textContent = buyerName;
    const body = $('drawerBody');

    const uniqueSales = new Set(chains.map((c) => c.l1.name)).size;
    const uniqueHeads = new Set(chains.map((c) => c.l2.name)).size;
    const uniqueMerchants = new Set(chains.map((c) => c.l3.name)).size;

    let html = `
      <div class="lookup-summary">
        Linked to <strong>${uniqueMerchants}</strong> Merchant${uniqueMerchants === 1 ? '' : 's'},
        <strong>${uniqueHeads}</strong> Merchant Head${uniqueHeads === 1 ? '' : 's'}, and
        <strong>${uniqueSales}</strong> Sales Person${uniqueSales === 1 ? '' : 's'}
        (${chains.length} total path${chains.length === 1 ? '' : 's'}).
      </div>
    `;

    for (const ch of chains) {
      html += `
        <div class="lookup-chain-card">
          <div class="chain-step"><span class="level-badge lvl-1">L1 Sales</span> <strong>${escapeHtml(ch.l1.name)}</strong></div>
          <div class="chain-step"><span class="level-badge lvl-2">L2 Head</span> <strong>${escapeHtml(ch.l2.name)}</strong></div>
          <div class="chain-step"><span class="level-badge lvl-3">L3 Merch</span> <strong>${escapeHtml(ch.l3.name)}</strong></div>
          ${ch.l4.notes ? `<div class="chain-step"><span class="level-badge lvl-4">Notes</span> <span>${escapeHtml(ch.l4.notes)}</span></div>` : ''}
        </div>
      `;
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
     CRUD Modals (Add / Edit / Delete Nodes & Workspaces)
     ========================================================= */
  function openNodeModal(mode, level, parentId = null, nodeId = null) {
    const ws = activeWorkspace();
    if (!ws) return;
    state.nodeModalContext = { mode, level, parentId, nodeId };

    const title = mode === 'add'
      ? `Add ${LEVEL_META[level].label}`
      : `Edit ${LEVEL_META[level].label}`;
    $('nodeModalTitle').textContent = title;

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
      const newNode = { id: uid(), level: ctx.level, name, notes, children: [] };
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
      showToast(`Added ${LEVEL_META[ctx.level].label}: ${name}`);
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
     Excel / CSV Importer & Smart Column Mapper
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

  function populateImportModal() {
    const sess = state.importSession;
    if (!sess) return;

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

    const autoMatch = (patterns, fallbackIdx) => {
      const idx = headers.findIndex((h) => patterns.some((p) => p.test(h)));
      return idx >= 0 ? idx : Math.min(fallbackIdx, headers.length - 1);
    };

    const m1 = autoMatch([/sales\s*person/i, /sales\s*rep/i, /\bsales\b/i, /\bsp\b/i], 0);
    const m2 = autoMatch([/merchant\s*head/i, /\bhead\b/i, /\blead\b/i, /\bmh\b/i], 1);
    const m3 = autoMatch([/^merchant$/i, /merch(?!.*head)/i], 2);
    const m4 = autoMatch([/buyer/i, /customer/i, /client/i, /account/i, /brand/i], 3);

    const buildOpts = (selectedIdx) =>
      headers.map((h, i) => `<option value="${i}" ${i === selectedIdx ? 'selected' : ''}>${escapeHtml(h)}</option>`).join('');

    $('mapCol1').innerHTML = buildOpts(m1);
    $('mapCol2').innerHTML = `<option value="-1">(None)</option>` + buildOpts(m2);
    $('mapCol3').innerHTML = `<option value="-1">(None)</option>` + buildOpts(m3);
    $('mapCol4').innerHTML = `<option value="-1">(None)</option>` + buildOpts(m4);

    const previewRows = rows.slice(0, 5);
    const table = $('importPreviewTable');
    table.innerHTML = `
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

    const c1 = parseInt($('mapCol1').value, 10);
    const c2 = parseInt($('mapCol2').value, 10);
    const c3 = parseInt($('mapCol3').value, 10);
    const c4 = parseInt($('mapCol4').value, 10);
    const mode = $('importModeSelect').value;

    const records = sess.rows.map((r) => ({
      l1: r[c1] !== undefined ? String(r[c1]).trim() : '',
      l2: c2 >= 0 && r[c2] !== undefined ? String(r[c2]).trim() : '',
      l3: c3 >= 0 && r[c3] !== undefined ? String(r[c3]).trim() : '',
      l4: c4 >= 0 && r[c4] !== undefined ? String(r[c4]).trim() : ''
    })).filter((rec) => rec.l1);

    const existing = mode === 'merge' ? ws.tree : [];
    ws.tree = buildTreeFromRows(records, existing);
    state.collapsedIds.clear();

    $('importModal').classList.add('hidden');
    await persistActiveWorkspace();
    renderAll();
    if (state.view === 'mindmap') setTimeout(fitMindMapToScreen, 40);
    showToast(`Imported ${records.length} rows into "${ws.name}"`);
  }

  /* =========================================================
     Exports: PNG, PDF, XLSX, Indented CSV, JSON Backup/Restore
     ========================================================= */
  function flattenTreeRows(tree) {
    const rows = [];
    for (const l1 of tree) {
      if (!l1.children?.length) {
        rows.push([l1.name, '', '', '', l1.notes || '']);
        continue;
      }
      for (const l2 of l1.children) {
        if (!l2.children?.length) {
          rows.push([l1.name, l2.name, '', '', l2.notes || '']);
          continue;
        }
        for (const l3 of l2.children) {
          if (!l3.children?.length) {
            rows.push([l1.name, l2.name, l3.name, '', l3.notes || '']);
            continue;
          }
          for (const l4 of l3.children) {
            rows.push([l1.name, l2.name, l3.name, l4.name, l4.notes || '']);
          }
        }
      }
    }
    return rows;
  }

  function exportXlsx() {
    const ws = activeWorkspace();
    if (!ws || !ws.tree.length) return showToast('Nothing to export yet.');
    if (typeof XLSX === 'undefined') return showToast('SheetJS unavailable.');

    const rows = flattenTreeRows(ws.tree);
    const sheetData = [
      ['Sales Person', 'Merchant Head', 'Merchant', 'Buyer', 'Notes'],
      ...rows
    ];
    const wb = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet(sheetData);
    sheet['!cols'] = [{ wch: 22 }, { wch: 22 }, { wch: 22 }, { wch: 24 }, { wch: 28 }];
    XLSX.utils.book_append_sheet(wb, sheet, 'Hierarchy');
    XLSX.writeFile(wb, `${ws.name.replace(/[^a-z0-9_-]+/gi, '_')}_hierarchy.xlsx`);
    showToast('Exported .xlsx workbook');
  }

  function exportIndentedCsv() {
    const ws = activeWorkspace();
    if (!ws || !ws.tree.length) return showToast('Nothing to export yet.');

    const csvCell = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
    const lines = [['Level', 'Hierarchy Tree', 'Sales Person', 'Merchant Head', 'Merchant', 'Buyer', 'Notes'].map(csvCell).join(',')];

    for (const l1 of ws.tree) {
      lines.push(['L1 Sales Person', l1.name, l1.name, '', '', '', l1.notes || ''].map(csvCell).join(','));
      for (const l2 of l1.children || []) {
        lines.push(['L2 Merchant Head', `  ${l2.name}`, l1.name, l2.name, '', '', l2.notes || ''].map(csvCell).join(','));
        for (const l3 of l2.children || []) {
          lines.push(['L3 Merchant', `    ${l3.name}`, l1.name, l2.name, l3.name, '', l3.notes || ''].map(csvCell).join(','));
          for (const l4 of l3.children || []) {
            lines.push(['L4 Buyer', `      ${l4.name}`, l1.name, l2.name, l3.name, l4.name, l4.notes || ''].map(csvCell).join(','));
          }
        }
      }
    }

    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    triggerDownload(blob, `${ws.name.replace(/[^a-z0-9_-]+/gi, '_')}_indented.csv`);
    showToast('Exported indented CSV');
  }

  function exportJsonBackup() {
    const payload = {
      app: 'MerchMap PWA',
      version: 1,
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
        for (const ws of list) {
          if (ws.id && ws.name && Array.isArray(ws.tree)) {
            await Storage.saveWorkspace(ws);
          }
        }
        state.workspaces = await Storage.getAllWorkspaces();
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
    if (typeof html2canvas === 'undefined') {
      return showToast('html2canvas is unavailable offline.');
    }

    const stage = $('mindmapStage');
    const prevTransform = stage.style.transform;
    stage.style.transform = 'translate(0px, 0px) scale(1)';

    try {
      const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg-app').trim() || '#f8fafc';
      const canvas = await html2canvas(stage, {
        backgroundColor: bg,
        scale: 2,
        useCORS: true
      });

      const fileBase = ws.name.replace(/[^a-z0-9_-]+/gi, '_');
      if (type === 'png') {
        const link = document.createElement('a');
        link.download = `${fileBase}_mindmap.png`;
        link.href = canvas.toDataURL('image/png');
        link.click();
        showToast('Exported Mind Map PNG');
      } else if (type === 'pdf') {
        if (typeof window.jspdf === 'undefined') {
          showToast('jsPDF is unavailable offline.');
          return;
        }
        const { jsPDF } = window.jspdf;
        const imgData = canvas.toDataURL('image/png');
        const orientation = canvas.width >= canvas.height ? 'l' : 'p';
        const pdf = new jsPDF({
          orientation,
          unit: 'px',
          format: [canvas.width / 2, canvas.height / 2]
        });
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
    try {
      localStorage.setItem(LS_THEME_KEY, theme);
    } catch (_e) { /* ignore */ }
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
    // Theme & Network
    $('btnThemeToggle').addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      applyTheme(next);
    });
    window.addEventListener('online', updateNetworkPill);
    window.addEventListener('offline', updateNetworkPill);

    // View Switcher
    $('btnViewMindMap').addEventListener('click', () => switchView('mindmap'));
    $('btnViewAccordion').addEventListener('click', () => switchView('accordion'));

    // Search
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
        const ws = { id: uid(), name, tree: [], updatedAt: new Date().toISOString() };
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

    // Sample Data & Add Root
    const loadSample = async () => {
      const ws = activeWorkspace();
      if (!ws) return;
      ws.tree = createSampleTree();
      state.collapsedIds.clear();
      await persistActiveWorkspace();
      renderAll();
      if (state.view === 'mindmap') setTimeout(fitMindMapToScreen, 40);
      showToast('Loaded sample Sales & Merchandising hierarchy');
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

    // Pan & Wheel Zoom on Mind Map Viewport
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

    // Touch Pan & Pinch Zoom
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

    // Delegated Node Clicks (Mind Map & Accordion)
    const handleNodeAction = (e) => {
      const btn = e.target.closest('[data-action]');
      const ws = activeWorkspace();
      if (!ws) return;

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
        } else if (action === 'add-child') {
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

      if (found.node.level === 4) {
        openBuyerReverseLookup(found.node.name);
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

    let list = await Storage.getAllWorkspaces();
    if (!list.length) {
      const defaultWs = {
        id: uid(),
        name: 'Default Board',
        tree: [],
        updatedAt: new Date().toISOString()
      };
      await Storage.saveWorkspace(defaultWs);
      list = [defaultWs];
    }

    state.workspaces = list;
    const savedActive = Storage.getActiveId();
    state.activeWorkspaceId = list.some((w) => w.id === savedActive)
      ? savedActive
      : list[0].id;

    // Default to Accordion on narrow mobile screens, Mind Map on desktop
    if (window.innerWidth < 720) {
      state.view = 'accordion';
      $('btnViewMindMap').classList.remove('active');
      $('btnViewAccordion').classList.add('active');
    }

    bindEvents();
    renderAll();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
