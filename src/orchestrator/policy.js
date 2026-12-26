/**
 * RBAC Policy Engine for Synapse control plane.
 * Enforces role-based access for operator actions and audits denials.
 * Implementation based on docs/rbac-policy-matrix.md.
 *
 * Granular allow/deny and project scope are evaluated by evaluateAccess().
 * Legacy authorize() without `granular: true` keeps the historical
 * allowsAction() matrix so existing master tokens and api-keys.json records
 * do not change behavior.
 */

import { createLogger } from '../logger.js';

const log = createLogger('policy-engine');

/** Actions a non-admin principal must never receive through allowActions. */
export const ADMIN_ONLY_ACTIONS = Object.freeze([
  'auth_token_rotate',
  'users_read',
  'users_create',
  'users_update',
  'users_delete',
  'users_reset_password',
  'api_keys_admin',
  'access_admin',
  'system_restart',
]);

const ADMIN_ONLY = new Set(ADMIN_ONLY_ACTIONS);

/**
 * Canonical granular action catalog. UI and /api/access/permissions share this.
 * Role presets are derived from it — do not duplicate the list in the client.
 */
export const LIST_GRANULAR_ACTIONS = Object.freeze([
  {
    group: 'Projects',
    actions: [
      { id: 'project_layout', label: 'Edit project layout' },
      { id: 'project_lifecycle', label: 'Change project lifecycle' },
      { id: 'project_patch', label: 'Update project settings' },
      { id: 'subproject_create', label: 'Create subprojects' },
      { id: 'project_restore', label: 'Restore snapshots' },
      { id: 'settings_project_mode', label: 'Change project mode' },
    ],
  },
  {
    group: 'Tasks & Campaigns',
    actions: [
      { id: 'campaign_pause', label: 'Pause campaigns' },
      { id: 'campaign_resume', label: 'Resume campaigns' },
      { id: 'campaign_priority', label: 'Change campaign priority' },
      { id: 'task_pause', label: 'Pause tasks' },
      { id: 'task_cancel', label: 'Cancel tasks' },
      { id: 'task_create', label: 'Create tasks' },
      { id: 'task_complete', label: 'Complete tasks' },
      { id: 'task_update', label: 'Update tasks' },
      { id: 'dispatch_reroute', label: 'Reroute dispatches' },
      { id: 'dispatch_steer', label: 'Steer dispatches' },
      { id: 'checkpoint_replay', label: 'Replay checkpoints' },
      { id: 'provider_pause', label: 'Pause providers' },
      { id: 'provider_resume', label: 'Resume providers' },
      { id: 'control_plane_mutation', label: 'Other control-plane changes' },
    ],
  },
  {
    group: 'Loops & Approvals',
    actions: [
      { id: 'loop_run', label: 'Run loops' },
      { id: 'loop_approve', label: 'Approve loops' },
      { id: 'loop_cancel', label: 'Cancel loops' },
      { id: 'loop_publish', label: 'Publish loops' },
      { id: 'milestone_approve', label: 'Approve milestones' },
      { id: 'milestone_status_update', label: 'Update milestone status' },
      { id: 'milestone_boundary_hold', label: 'Hold milestone boundaries' },
      { id: 'milestone_boundary_release', label: 'Release milestone boundaries' },
      { id: 'swarm_peer_action', label: 'Swarm peer actions' },
      { id: 'council_start', label: 'Start councils' },
      { id: 'escalation_resolve', label: 'Resolve escalations' },
    ],
  },
  {
    group: 'PRs & Git',
    actions: [
      { id: 'pr_review_draft', label: 'Draft PR reviews' },
      { id: 'pr_merge', label: 'Merge pull requests' },
      { id: 'pr_close', label: 'Close pull requests' },
      { id: 'pr_github_bind', label: 'Bind GitHub pull requests' },
      { id: 'campaign_merge', label: 'Merge campaign branches' },
    ],
  },
  {
    group: 'Templates',
    actions: [
      { id: 'loop_schedule', label: 'Schedule loops' },
      { id: 'webhook_create', label: 'Create webhooks' },
      { id: 'webhook_delete', label: 'Delete webhooks' },
      { id: 'credential_create', label: 'Create credentials' },
      { id: 'credential_delete', label: 'Delete credentials' },
    ],
  },
  {
    group: 'Settings & Access',
    actions: [
      { id: 'settings_pace', label: 'Edit pacing' },
      { id: 'settings_routing', label: 'Edit routing' },
      { id: 'settings_cb', label: 'Edit circuit breaker' },
      { id: 'settings_tasks', label: 'Edit task settings' },
      { id: 'settings_timezone', label: 'Edit timezone' },
      { id: 'settings_escalation', label: 'Edit escalation' },
      { id: 'settings_self_heal', label: 'Edit self-heal settings' },
      { id: 'chat_config', label: 'Edit chat settings' },
      { id: 'swarm_config', label: 'Edit swarm config' },
      { id: 'api_keys_read', label: 'List API keys' },
      { id: 'api_key_create', label: 'Create API keys' },
      { id: 'api_key_revoke', label: 'Revoke API keys' },
      { id: 'routing_recommendation', label: 'Read routing recommendations' },
      { id: 'auth_token_rotate', label: 'Rotate master token', adminOnly: true },
      { id: 'users_read', label: 'List users', adminOnly: true },
      { id: 'users_create', label: 'Create users', adminOnly: true },
      { id: 'users_update', label: 'Update users', adminOnly: true },
      { id: 'users_delete', label: 'Delete users', adminOnly: true },
      { id: 'users_reset_password', label: 'Reset passwords', adminOnly: true },
      { id: 'api_keys_admin', label: 'Administer API keys', adminOnly: true },
      { id: 'access_admin', label: 'Administer access control', adminOnly: true },
      { id: 'system_restart', label: 'Drain and restart server', adminOnly: true },
    ],
  },
]);

/** Operator-route actions that are enforced but not shown as matrix rows. */
const INTERNAL_OPERATOR_ACTIONS = Object.freeze([
  'agent_activate', 'agent_config_update', 'agent_create', 'agent_deactivate', 'agent_delete',
  'agent_pause', 'agent_resume', 'agents_all_pause', 'agents_all_resume', 'alert_ack', 'alert_ack_all',
  'apply_routing_recommendation', 'audit_export', 'audit_schedule', 'campaign_approve_cycle',
  'campaign_complete', 'campaign_read', 'campaign_failure_ack', 'campaign_milestone_evidence', 'campaign_recovery_ack', 'campaign_reject', 'campaign_rollback',
  'campaign_retire', 'campaign_revive', 'cb_hold', 'cb_reset', 'circuit_breaker_hold', 'circuit_breaker_reset',
  'council_cancel', 'council_verdict', 'cross_project_scan', 'dispatch_replay', 'execution_windows',
  'global_agent_priority_update', 'harness_qualify_resume', 'loop_effect_resolve', 'loop_evidence_download',
  'loop_schedule_delete', 'mcp_reconnect', 'operator_stream', 'pattern_scan', 'pr_evidence_download', 'pr_github_evidence',
  'project_promote', 'project_restore_preview', 'project_retire', 'project_revive', 'project_snapshot_export',
  'provider_failover', 'provider_quota', 'rollback_routing_weights', 'routing:rollback',
  'routing_proposal_approve', 'routing_weight_override', 'schedule_pause', 'schedule_resume',
  'ssrf_policy_update', 'swarm_admin', 'task_consult', 'task_dismiss', 'task_escalate', 'task_resume',
  'view_error_chains', 'view_trace', 'view_telemetry', 'weight_override',
]);

const CATALOG_IDS = LIST_GRANULAR_ACTIONS.flatMap(group => group.actions.map(action => action.id));
const CATALOG_ID_SET = new Set(CATALOG_IDS);
const INTERNAL_SET = new Set(INTERNAL_OPERATOR_ACTIONS);

const REVIEWER_DEFAULTS = new Set(['campaign_pause', 'swarm_peer_action', 'routing_recommendation', 'view_telemetry']);
const VIEWER_DEFAULTS = new Set(['routing_recommendation', 'view_telemetry']);

/** Global admin/settings/user/key mutations a project-scoped principal cannot perform. */
const SCOPED_GLOBAL_DENY = new Set([
  ...ADMIN_ONLY_ACTIONS,
  'api_keys_read', 'api_key_create', 'api_key_revoke',
  'settings_pace', 'settings_routing', 'settings_cb', 'settings_tasks', 'settings_timezone',
  'settings_escalation', 'settings_self_heal', 'settings_project_mode', 'chat_config', 'swarm_config', 'swarm_admin',
  'ssrf_policy_update', 'global_agent_priority_update', 'project_layout', 'audit_export',
  'provider_pause', 'provider_resume', 'agents_all_pause', 'agents_all_resume',
  'agent_create', 'agent_delete', 'credential_create', 'credential_delete',
  'webhook_create', 'webhook_delete', 'cb_hold', 'cb_reset', 'provider_failover', 'provider_quota',
]);

export const ROLE_PRESETS = Object.freeze([
  { id: 'admin', label: 'Admin' },
  { id: 'operator', label: 'Operator' },
  { id: 'reviewer', label: 'Reviewer' },
  { id: 'viewer', label: 'Viewer' },
]);

export function knownActionIds() {
  return new Set([...CATALOG_ID_SET, ...INTERNAL_SET]);
}

export function isKnownGrantAction(action) {
  return CATALOG_ID_SET.has(action);
}

export function isAdminOnlyAction(action) {
  return ADMIN_ONLY.has(action);
}

function operatorIds() {
  const ids = new Set(INTERNAL_SET);
  for (const id of CATALOG_ID_SET) {
    if (!ADMIN_ONLY.has(id)) ids.add(id);
  }
  return ids;
}

function adminIds() {
  const ids = operatorIds();
  for (const id of ADMIN_ONLY) ids.add(id);
  for (const id of CATALOG_ID_SET) ids.add(id);
  return ids;
}

export function roleDefaultIds(role) {
  if (role === 'admin') return adminIds();
  if (role === 'operator') return operatorIds();
  if (role === 'reviewer') return new Set(REVIEWER_DEFAULTS);
  if (role === 'viewer' || role === 'support') return new Set(VIEWER_DEFAULTS);
  if (role === 'agent_operator') return new Set(['swarm_peer_action']);
  return new Set();
}

/** Catalog actions included by a role preset (UI source of truth). */
export function rolePresetActions(role) {
  const defaults = roleDefaultIds(role);
  return CATALOG_IDS.filter(id => defaults.has(id));
}

export function permissionCatalog() {
  return {
    roles: ROLE_PRESETS.map(role => ({
      ...role,
      actions: rolePresetActions(role.id),
    })),
    groups: LIST_GRANULAR_ACTIONS,
    adminOnly: ADMIN_ONLY_ACTIONS,
  };
}

/**
 * Strict permission evaluation.
 * 1. denyActions always wins.
 * 2. Project scope denies out-of-scope targets and global admin/settings mutations.
 * 3. allowActions grants a known catalog action (never an admin-only action unless role is admin).
 * 4. Otherwise the role preset must include the action. Unknown actions fail closed.
 */
const WORKER_DENIED_ACTIONS = new Set([
  'task_complete',
  'task_update',
  'milestone_status_update',
  'milestone_boundary_release',
]);

export function evaluateAccess({
  role = null,
  action = null,
  projectId = null,
  allowActions = [],
  denyActions = [],
  allowedProjects = null,
  scopedProjectId = null,
} = {}) {
  if (typeof action !== 'string' || !action) return { allowed: false, reason: 'unknown' };
  // A05 defense-in-depth: worker/agent credentials must never self-certify tasks or release boundaries.
  if ((role === 'agent' || role === 'agent_operator') && WORKER_DENIED_ACTIONS.has(action)) {
    return { allowed: false, reason: 'worker-denied' };
  }
  const denies = Array.isArray(denyActions) ? denyActions : [];
  if (denies.includes(action)) return { allowed: false, reason: 'deny' };

  const scope = Array.isArray(allowedProjects)
    ? allowedProjects
    : (scopedProjectId ? [scopedProjectId] : null);
  if (scope && projectId && !scope.includes(projectId)) {
    return { allowed: false, reason: 'project' };
  }
  // Catch-all mutations are global unless the caller names an in-scope project.
  if (scope && !projectId && action === 'control_plane_mutation') {
    return { allowed: false, reason: 'scoped-global' };
  }
  if (scope && SCOPED_GLOBAL_DENY.has(action)) {
    return { allowed: false, reason: 'scoped-global' };
  }

  const allows = Array.isArray(allowActions) ? allowActions : [];
  if (allows.includes(action)) {
    if (!CATALOG_ID_SET.has(action)) return { allowed: false, reason: 'unknown' };
    if (ADMIN_ONLY.has(action) && role !== 'admin') return { allowed: false, reason: 'escalation' };
    return { allowed: true, reason: 'allow' };
  }

  if (roleDefaultIds(role).has(action)) return { allowed: true, reason: 'role' };
  return { allowed: false, reason: 'closed' };
}

export function effectivePermissions({ role, allowActions = [], denyActions = [] } = {}) {
  const granted = new Set(rolePresetActions(role));
  for (const action of allowActions || []) {
    if (!CATALOG_ID_SET.has(action)) continue;
    if (ADMIN_ONLY.has(action) && role !== 'admin') continue;
    granted.add(action);
  }
  for (const action of denyActions || []) granted.delete(action);
  return [...granted].sort();
}

export function projectScopeOf(principal) {
  if (!principal) return null;
  if (Array.isArray(principal.allowedProjects)) return principal.allowedProjects;
  if (principal.scopedProjectId) return [principal.scopedProjectId];
  return null;
}

/**
 * allowedProjects === null (and no legacy scopedProjectId) → every project.
 * An array is a strict allow-list: [] is zero projects, never all projects.
 */
export function principalIsUnscoped(authResult) {
  if (!authResult || typeof authResult !== 'object') return false;
  if (Array.isArray(authResult.allowedProjects)) return false;
  if (authResult.scopedProjectId) return false;
  return true;
}

export function principalAllowsProject(authResult, projectId) {
  if (!authResult || typeof authResult !== 'object') return false;
  if (projectId == null || projectId === '') return false;
  if (Array.isArray(authResult.allowedProjects)) return authResult.allowedProjects.includes(projectId);
  if (authResult.scopedProjectId) return authResult.scopedProjectId === projectId;
  return true;
}

export function projectInScope(principal, projectId) {
  return principalAllowsProject(principal, projectId);
}

export class PolicyEngine {
  /**
   * @param {object} deps
   * @param {object} deps.config - Orchestrator config (config.auth.userRoles, config.auth.roles)
   * @param {object} deps.operatorAuditStore - Store for audit logs
   */
  constructor({ config, operatorAuditStore }) {
    this.config = config;
    this.operatorAuditStore = operatorAuditStore;
    this.roles = config?.auth?.roles || {
      ADMIN: 'admin',
      OPERATOR: 'operator',
      REVIEWER: 'reviewer',
      SUPPORT: 'support',
      VIEWER: 'viewer',
    };
  }

  resolveRole(requestUserId, roleHint) {
    const userRoles = this.config?.auth?.userRoles || {};
    const mapped = requestUserId && Object.hasOwn(userRoles, requestUserId) ? userRoles[requestUserId] : null;
    if (!roleHint || !mapped || roleHint === mapped) return roleHint || mapped || (requestUserId ? this.roles.OPERATOR : null);
    const admin = this.roles.ADMIN || 'admin';
    if (roleHint === admin || (roleHint === this.roles.OPERATOR && mapped !== admin)) return mapped;
    if (mapped === admin || mapped === this.roles.OPERATOR) return roleHint;
    return this.roles.VIEWER || 'viewer';
  }

  allowsAction(userRole, action) {
    const isAdmin = userRole === (this.roles.ADMIN || 'admin');
    if (action === 'auth_token_rotate' || action === 'system_restart') return isAdmin;
    const isReadRole = isAdmin
      || userRole === (this.roles.OPERATOR || 'operator')
      || userRole === (this.roles.REVIEWER || 'reviewer')
      || userRole === (this.roles.VIEWER || 'viewer')
      || userRole === (this.roles.SUPPORT || 'support')
      || userRole === 'viewer'
      || userRole === 'support'
      || userRole === 'reviewer';
    if (action === 'view_telemetry' || action === 'routing_recommendation') {
      return isReadRole;
    }
    return isAdmin || userRole === this.roles.OPERATOR
      || (userRole === this.roles.REVIEWER && (action === 'campaign_pause' || action === 'swarm_peer_action'))
      || (userRole === 'agent_operator' && action === 'swarm_peer_action');
  }

  /** Enforce the request policy and audit denials. */
  authorize(req, requestUserId, context) {
    const { action, projectId, campaignId, roleHint, ...additionalContext } = context;
    const userRole = this.resolveRole(requestUserId, roleHint);
    const path = new URL(req.url, 'http://localhost').pathname;
    const permitted = context.granular
      ? evaluateAccess({
        role: userRole,
        action,
        projectId,
        allowActions: context.allowActions,
        denyActions: context.denyActions,
        allowedProjects: context.allowedProjects,
        scopedProjectId: context.scopedProjectId,
      }).allowed
      : this.allowsAction(userRole, action);
    if (!permitted) {
      log.warn('RBAC denied', { userId: requestUserId, role: userRole, action, path });

      if (this.operatorAuditStore) {
        const source = req.headers['x-audit-source'] || null;
        const auditReason = req.headers['x-audit-reason'] || null;
        const correlationId = req.headers['x-correlation-id'] || null;
        const traceId = req.headers['x-trace-id'] || null;
        const dispatchId = req.headers['x-dispatch-id'] || null;

        const resource = campaignId
          ? `campaign:${campaignId}`
          : projectId
            ? `project:${projectId}`
            : path;

        const entry = {
          action: 'rbac_denied',
          operatorId: requestUserId || 'anonymous',
          role: userRole || 'none',
          path,
          method: req.method,
          status: 'failure',
          decision: 'deny',
          requestedAction: action || 'unknown',
          resource,
          timestamp: new Date().toISOString(),
          details: additionalContext?.details || `Unauthorized attempt for ${action || 'unknown action'}`,
          source,
          reason: auditReason,
          correlationId,
          traceId,
          dispatchId,
          ...additionalContext,
        };

        if (projectId) entry.projectId = projectId;
        if (campaignId) entry.campaignId = campaignId;

        this.operatorAuditStore.append(entry);
      }
      return false;
    }

    return true;
  }

  enforce({ action, resource, operatorId, projectId }) {
    const userRoles = this.config?.auth?.userRoles || {};
    const userRole = operatorId ? (userRoles[operatorId] || this.roles.OPERATOR) : null;

    let isAuthorized = false;
    let reason = null;

    if (userRole === this.roles.ADMIN) {
      isAuthorized = true;
    } else if (userRole === this.roles.OPERATOR) {
      isAuthorized = true;
    } else if (userRole === this.roles.REVIEWER) {
      if (action === 'routing_recommendation' || action === 'campaign_pause') {
        isAuthorized = true;
      } else {
        reason = `Role '${userRole}' is not authorized for action '${action}'`;
      }
    } else if ((userRole === this.roles.SUPPORT || userRole === this.roles.VIEWER || userRole === 'support' || userRole === 'viewer') && action === 'routing_recommendation') {
      isAuthorized = true;
    } else {
      reason = `Role '${userRole}' is not authorized for action '${action}'`;
    }

    if (!isAuthorized && !reason) {
      reason = `Insufficient permissions: role '${userRole || 'none'}' cannot perform '${action}'`;
    }

    return {
      allowed: isAuthorized,
      reason: reason || undefined,
    };
  }
}

export function createPolicyEngine(deps) {
  return new PolicyEngine(deps);
}
