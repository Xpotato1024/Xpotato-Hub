import { protocolVersion as dispatcherVersion } from './server.mjs';

const supportedVersions = ['2025-11-25', '2025-06-18'];
const listTool = {
  name: 'hub_tasks_list',
  description: 'List explicitly configured task IDs and their current execution states.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
};
const executionStates = new Set([
  'unregistered', 'ready', 'claimed', 'running', 'waiting', 'verification', 'failed', 'accepted', 'recovery'
]);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonemptyString = value => typeof value === 'string' && value.trim().length > 0;
const isRequestId = value => typeof value === 'string' || Number.isSafeInteger(value);
const success = (id, result) => ({ jsonrpc: '2.0', id, result });
const failure = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
export const parseError = () => failure(null, -32700, 'Parse error');

function hasOnly(params, keys) {
  return isObject(params) && Object.keys(params).every(key => keys.includes(key) || key === '_meta') &&
    (!Object.hasOwn(params, '_meta') || isObject(params._meta));
}

export function createSession({ dispatch, taskIds }) {
  if (!Array.isArray(taskIds) || taskIds.length === 0 ||
      taskIds.some(id => !isNonemptyString(id) || id.includes('*'))) {
    throw new Error('Explicit task scope required');
  }
  const scope = new Set(taskIds);
  const actor = Object.freeze({ id: 'local-stdio-readonly', kind: 'agent', taskIds: Object.freeze([...scope]) });
  let phase = 'new';

  async function listTasks(id) {
    try {
      const reply = await dispatch({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: {
          name: listTool.name,
          arguments: {},
          _meta: {
            'io.modelcontextprotocol/protocolVersion': dispatcherVersion,
            'io.modelcontextprotocol/clientCapabilities': {}
          }
        }
      }, actor);
      const rows = reply.result?.structuredContent?.tasks;
      if (reply.error || reply.result?.isError !== false || !Array.isArray(rows)) {
        throw new Error('Invalid dispatcher result');
      }
      const scopedStates = new Map();
      for (const row of rows) {
        const taskId = row?.task?.id;
        if (!scope.has(taskId)) continue;
        if (!executionStates.has(row.executionState) || scopedStates.has(taskId)) {
          throw new Error('Invalid scoped task state');
        }
        scopedStates.set(taskId, row.executionState);
      }
      const structuredContent = {
        tasks: Array.from(scopedStates, ([id, executionState]) => ({ id, executionState }))
      };
      return success(id, {
        content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
        structuredContent,
        isError: false
      });
    } catch {
      return success(id, {
        content: [{ type: 'text', text: 'Unable to read the configured task data.' }],
        isError: true
      });
    }
  }

  return async function receive(message) {
    if (!isObject(message) || message.jsonrpc !== '2.0' ||
        (Object.hasOwn(message, 'id') && !isRequestId(message.id))) {
      return failure(null, -32600, 'Invalid Request');
    }
    const { id, method } = message;
    if (typeof method !== 'string') return failure(isRequestId(id) ? id : null, -32600, 'Invalid Request');
    const params = Object.hasOwn(message, 'params') ? message.params : {};
    if (id === undefined) {
      if (method === 'notifications/initialized' && phase === 'awaiting-initialized' && hasOnly(params, [])) {
        phase = 'ready';
      }
      return undefined;
    }

    const invalidParams = () => failure(id, -32602, 'Invalid params');
    if (method === 'ping') return hasOnly(params, []) ? success(id, {}) : invalidParams();
    if (method === 'initialize') {
      if (phase !== 'new') return failure(id, -32600, 'Already initialized');
      if (!hasOnly(params, ['protocolVersion', 'clientInfo', 'capabilities']) ||
          !isNonemptyString(params.protocolVersion) || !isObject(params.capabilities) ||
          !isObject(params.clientInfo) || !isNonemptyString(params.clientInfo.name) ||
          !isNonemptyString(params.clientInfo.version)) return invalidParams();
      phase = 'awaiting-initialized';
      return success(id, {
        protocolVersion: supportedVersions.includes(params.protocolVersion) ? params.protocolVersion : supportedVersions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'Xpotato-Hub-local-readonly', version: '1.0.0' }
      });
    }
    if (method !== 'tools/list' && method !== 'tools/call') return failure(id, -32601, 'Method not found');
    if (phase !== 'ready') return failure(id, -32002, 'Server is not initialized');
    if (method === 'tools/list') return hasOnly(params, []) ? success(id, { tools: [listTool] }) : invalidParams();
    if (!hasOnly(params, ['name', 'arguments']) || typeof params.name !== 'string') return invalidParams();
    if (params.name !== listTool.name) return failure(id, -32602, 'Unknown tool');
    if (Object.hasOwn(params, 'arguments') && (!isObject(params.arguments) || Object.keys(params.arguments).length > 0)) {
      return invalidParams();
    }
    return listTasks(id);
  };
}
