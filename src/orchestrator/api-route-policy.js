/**
 * Central route policy. Mutations stay default-deny. Fleet context is a
 * read of the view/telemetry scope, never a control-plane mutation.
 */
const MUTATING_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function mutationActionForRoute(method, path) {
  if (!MUTATING_HTTP_METHODS.has(method) || path === '/mcp' || path === '/mcp/swarm') return null;
  // Workspace preview is read-only. Method policy (405) lives in the preview
  // handler so POST/PUT/PATCH/DELETE cannot become a control-plane write.
  if (/^\/api\/projects\/[^/]+\/preview(?:\/|$)/.test(path)) return null;
  if (/^\/api\/(?:project-tree\/(?:move|bulk-move)|project-groups(?:\/[^/]+)?)$/.test(path)) return 'project_layout';
  if (/^\/api\/projects\/[^/]+\/(?:lifecycle\/transitions|retire|revive)$/.test(path)) return 'project_lifecycle';
  if (/^\/api\/(?:projects\/[^/]+\/window(?:\/override)?|provider-windows(?:\/[^/]+\/override)?)$/.test(path)) return 'execution_windows';
  if (/^\/api\/provider-quotas(?:\/|$)/.test(path)) return 'provider_quota';
  if (path === '/api/config/chat') return 'chat_config';
  if (path === '/api/config/swarm' || /^\/api\/projects\/[^/]+\/swarm-config$/.test(path)) return 'swarm_config';
  if ((method === 'PATCH' && /^\/api\/swarms\/[^/]+$/.test(path)) || /^\/api\/swarms\/[^/]+\/close$/.test(path)) return 'swarm_admin';
  if (/^\/api\/projects\/[^/]+\/swarms$/.test(path) || /^\/api\/swarms\/[^/]+(?:\/|$)/.test(path)) return 'swarm_peer_action';
  if (path === '/api/auth/rotate') return 'auth_token_rotate';
  if (/^\/api\/projects\/[^/]+\/campaigns\/[^/]+\/pause$/.test(path)) return 'campaign_pause';
  if (method === 'POST' && /^\/api\/projects\/[^/]+\/tasks$/.test(path)) return 'task_create';
  if (method === 'POST' && /^\/api\/tasks\/[^/]+\/complete$/.test(path)) return 'task_complete';
  if (method === 'PATCH' && /^\/api\/projects\/[^/]+\/tasks\/[^/]+$/.test(path)) return 'task_update';
  if (method === 'POST' && /^\/api\/projects\/[^/]+\/tasks\/[^/]+\/subtasks\/[^/]+\/retry$/.test(path)) return 'task_update';
  if (method === 'PATCH' && /^\/api\/projects\/[^/]+\/campaigns\/[^/]+\/milestones\/[^/]+$/.test(path)) return 'milestone_status_update';
  if (/^\/api\/projects\/[^/]+\/campaigns\/[^/]+\/milestones\/[^/]+\/boundary\/hold$/.test(path)) return 'milestone_boundary_hold';
  if (/^\/api\/projects\/[^/]+\/campaigns\/[^/]+\/milestones\/[^/]+\/boundary\/release$/.test(path)) return 'milestone_boundary_release';
  if (path === '/api/routing-recommendations') return 'control_plane_mutation';
  if (method === 'PATCH' && path === '/api/pools/config') return 'control_plane_mutation';
  if (method === 'POST' && /^\/api\/pools\/[^/]+\/clear-eviction$/.test(path)) return 'control_plane_mutation';
  if (method === 'PATCH' && path === '/api/self-heal/config') return 'settings_self_heal';
  if (/^\/api\/self-heal(?:\/|$)/.test(path)) return 'control_plane_mutation';
  // In-flight directives. Do not match POST .../dispatches/:dispatchId/steer.
  if (/^\/api\/projects\/[^/]+\/steering(?:\/[^/]+)?$/.test(path)) return 'dispatch_steer';
  if (path === '/api/admin/restart') return 'system_restart';
  if (path === '/api/admin/drain' || path === '/api/admin/drain/cancel' || path === '/api/admin/harnesses/update') return 'control_plane_mutation';
  return 'control_plane_mutation';
}

/** Read scopes. Null means the route is not gated by this table. */
export function readScopeForRoute(method, path) {
  if (method !== 'GET' || path !== '/api/fleet/context') return null;
  return 'view_telemetry';
}
