import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { AtomicJsonStore, controlPlaneError, own } from './atomic-json-store.js';

const STEP = 1024;
const MAX_DEPTH = 4;
const invalid = message => controlPlaneError(400, 'INVALID_LAYOUT', message);

export class ProjectCatalog {
  constructor(baseDir, listProjects) {
    this.store = new AtomicJsonStore(join(baseDir, 'project-catalog.json'), {
      revision: 0, groups: {}, placements: {},
    });
    this.listProjects = listProjects;
  }

  sync() {
    const projects = this.listProjects().filter(project => !project.sealed);
    const current = this.store.value.placements;
    const ids = new Set(projects.map(project => project.id));
    if (Object.keys(current).some(id => !ids.has(id)) || projects.some(({ id }) => !own(current, id))) {
      this.store.transact(layout => {
        for (const id of Object.keys(layout.placements)) {
          if (!ids.has(id)) delete layout.placements[id];
        }
        let rank = this.siblings(layout, null).at(-1)?.row.sortOrder ?? 0;
        for (const { id } of projects) {
          if (!own(layout.placements, id)) {
            Object.defineProperty(layout.placements, id, {
              value: { groupId: null, sortOrder: rank += STEP },
              enumerable: true, writable: true, configurable: true,
            });
          }
        }
        layout.revision++;
      });
    }
  }

  read({ scope = null, canEdit = false } = {}) {
    if (scope) {
      const exists = this.listProjects().some(project => project.id === scope);
      return {
        revision: null, groups: [], placements: exists ? { [scope]: { groupId: null, sortOrder: 0 } } : {},
        capabilities: { canEdit: false },
      };
    }
    this.sync();
    const { revision, groups, placements } = this.store.value;
    return structuredClone({ revision, groups: Object.values(groups), placements, capabilities: { canEdit } });
  }

  edit(expectedRevision, mutate) {
    this.sync();
    if (!Number.isSafeInteger(expectedRevision)) throw invalid('expectedRevision must be an integer');
    const { revision } = this.store.value;
    if (revision !== expectedRevision) {
      throw controlPlaneError(409, 'STALE_LAYOUT', 'The project layout changed', { revision });
    }
    return this.store.transact(layout => {
      const result = mutate(layout);
      return { ...result, revision: ++layout.revision };
    });
  }

  siblings(layout, parent) {
    return [
      ...Object.entries(layout.groups).filter(([, row]) => row.parentGroupId === parent)
        .map(([id, row]) => ({ id, type: 'group', row })),
      ...Object.entries(layout.placements).filter(([, row]) => row.groupId === parent)
        .map(([id, row]) => ({ id, type: 'project', row })),
    ].sort((a, b) => a.row.sortOrder - b.row.sortOrder);
  }

  depth(layout, parent, movedId) {
    let depth = 0;
    while (parent !== null) {
      if (parent === movedId) throw invalid('A folder cannot contain itself');
      const group = own(layout.groups, parent);
      if (!group) throw invalid('Destination folder not found');
      depth++;
      parent = group.parentGroupId;
    }
    return depth;
  }

  height(layout, id) {
    return 1 + Math.max(0, ...Object.values(layout.groups)
      .filter(group => group.parentGroupId === id).map(group => this.height(layout, group.id)));
  }

  name(layout, input, parent, id) {
    const name = typeof input === 'string' ? input.trim() : '';
    if (!name || name.length > 100) throw invalid('Folder name must have 1–100 characters');
    if (Object.values(layout.groups).some(group => group.id !== id && group.parentGroupId === parent &&
          group.name.toLowerCase() === name.toLowerCase())) {
      throw controlPlaneError(409, 'DUPLICATE_FOLDER', 'A sibling folder already has that name');
    }
    return name;
  }

  createGroup({ name, parentGroupId = null, expectedRevision }) {
    return this.edit(expectedRevision, layout => {
      if (this.depth(layout, parentGroupId) >= MAX_DEPTH) throw invalid('Folders can be nested four levels deep');
      const id = randomUUID();
      const group = {
        id, name: this.name(layout, name, parentGroupId), parentGroupId,
        sortOrder: (this.siblings(layout, parentGroupId).at(-1)?.row.sortOrder ?? 0) + STEP,
      };
      layout.groups[id] = group;
      return { group };
    });
  }

  renameGroup(id, { name, expectedRevision }) {
    return this.edit(expectedRevision, layout => {
      const group = own(layout.groups, id);
      if (!group) throw controlPlaneError(404, 'FOLDER_NOT_FOUND', 'Folder not found');
      group.name = this.name(layout, name, group.parentGroupId, id);
      return { group };
    });
  }

  deleteGroup(id, { expectedRevision }) {
    return this.edit(expectedRevision, layout => {
      if (!own(layout.groups, id)) throw controlPlaneError(404, 'FOLDER_NOT_FOUND', 'Folder not found');
      if (this.siblings(layout, id).length) {
        throw controlPlaneError(409, 'FOLDER_NOT_EMPTY', 'Move the folder contents before deleting it');
      }
      delete layout.groups[id];
      return { deleted: id };
    });
  }

  move({ nodeType, nodeId, parentGroupId = null, before = null, after = null, expectedRevision }) {
    return this.edit(expectedRevision, layout => {
      this.moveNode(layout, { nodeType, nodeId, parentGroupId, before, after });
      return {};
    });
  }

  bulkMove({ projectIds, parentGroupId = null, expectedRevision }) {
    if (!Array.isArray(projectIds) || !projectIds.length || projectIds.length > 500 ||
        new Set(projectIds).size !== projectIds.length) throw invalid('Provide 1–500 distinct project IDs');
    return this.edit(expectedRevision, layout => {
      for (const nodeId of projectIds) {
        this.moveNode(layout, { nodeType: 'project', nodeId, parentGroupId, before: null, after: null });
      }
      return {};
    });
  }

  moveNode(layout, { nodeType, nodeId, parentGroupId, before, after }) {
    if (typeof nodeId !== 'string' || (parentGroupId !== null && typeof parentGroupId !== 'string')) {
      throw invalid('Invalid node or destination ID');
    }
    const isGroup = nodeType === 'group';
    const record = isGroup ? layout.groups : nodeType === 'project' ? layout.placements : {};
    const row = own(record, nodeId);
    if (!row) throw controlPlaneError(404, 'NODE_NOT_FOUND', 'Layout node not found');
    const depth = this.depth(layout, parentGroupId, isGroup ? nodeId : undefined);
    if (isGroup) {
      if (depth + this.height(layout, nodeId) > MAX_DEPTH) throw invalid('Folders can be nested four levels deep');
      this.name(layout, row.name, parentGroupId, nodeId);
    }

    const siblings = this.siblings(layout, parentGroupId).filter(node => node.id !== nodeId || node.type !== nodeType);
    const anchorIndex = anchor => {
      const index = siblings.findIndex(node => node.type === anchor?.nodeType && node.id === anchor?.nodeId);
      if (index < 0) throw invalid('Anchor must be another node in the destination');
      return index;
    };
    const position = before !== null ? anchorIndex(before) : after !== null ? anchorIndex(after) + 1 : siblings.length;
    if (before !== null && after !== null && anchorIndex(after) + 1 !== position) throw invalid('Anchors must be adjacent');
    row[isGroup ? 'parentGroupId' : 'groupId'] = parentGroupId;
    const left = siblings[position - 1]?.row.sortOrder ?? 0;
    const right = siblings[position]?.row.sortOrder ?? left + 2 * STEP;
    if (right - left > 1) {
      row.sortOrder = left + Math.floor((right - left) / 2);
    } else {
      siblings.splice(position, 0, { row });
      siblings.forEach((node, index) => { node.row.sortOrder = (index + 1) * STEP; });
    }
  }
}
