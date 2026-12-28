/**
 * MCP (Model Context Protocol) endpoint over Zotero's local HTTP server.
 *
 * Stateless JSON-RPC over POST. Tools and supported revisions are generated
 * from api/openapi.yaml. GET and DELETE return 405.
 */
import contract from './mcp-contract.json';
import {
  runSearchTool,
  runFindSimilarTool,
  runIndexStatusTool,
  isAllowedOrigin,
} from './http-tools';

declare const Zotero: any;

export const MCP_PATH = '/zotseek/mcp';

const { tools: TOOL_DEFINITIONS, versions: SUPPORTED_PROTOCOL_VERSIONS } = contract;
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[SUPPORTED_PROTOCOL_VERSIONS.length - 1];

// Zotero's _generateResponse() takes either a Content-Type string or an
// object of headers as the second element.
type EndpointResponse = [number, string | Record<string, string>, string];

function rpcError(id: any, code: number, message: string): object {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function ok(id: any, result: any): EndpointResponse {
  return [200, 'application/json', JSON.stringify({ jsonrpc: '2.0', id: id ?? null, result })];
}

function err(status: number, id: any, code: number, message: string): EndpointResponse {
  return [status, 'application/json', JSON.stringify(rpcError(id, code, message))];
}

function toolText(payload: any, isError = false): object {
  const result: any = {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
  if (isError) result.isError = true;
  return result;
}

async function callTool(id: any, params: any): Promise<EndpointResponse> {
  const name = params?.name;
  const args = params?.arguments || {};
  let payload: any;
  try {
    if (name === 'search') {
      payload = await runSearchTool(args);
    } else if (name === 'find_similar') {
      payload = await runFindSimilarTool(args);
    } else if (name === 'index_status') {
      payload = await runIndexStatusTool();
    } else {
      return err(200, id, -32602, `Unknown tool: ${String(name)}`);
    }
  } catch (e: any) {
    // Tool execution errors are MCP tool results, not protocol errors,
    // so the agent can read the message and react.
    return ok(id, toolText({ error: e?.message || String(e) }, true));
  }
  return ok(id, toolText(payload));
}

export async function handleMcpRequest(requestData: any): Promise<EndpointResponse> {
  const headers = requestData?.headers || {};
  if (!isAllowedOrigin(headers['origin'])) {
    return err(403, null, -32600, 'Forbidden: non-local Origin');
  }

  // Issue #71. A client opens the optional SSE stream with GET; a server
  // without one MUST answer 405, which the MCP SDK takes as "no stream" and
  // moves on. DELETE ends a session, and we never hand one out. Zotero's
  // responseCodes table has no 405, so the reason phrase reads "undefined";
  // clients check the code, as with 202 below.
  const method = requestData?.method;
  if (method === 'GET' || method === 'DELETE') {
    return [405, { 'Content-Type': 'text/plain', Allow: 'POST' }, 'Method Not Allowed\n'];
  }

  const msg = requestData?.data;
  if (
    !msg || typeof msg !== 'object' || Array.isArray(msg) ||
    msg.jsonrpc !== '2.0' || typeof msg.method !== 'string'
  ) {
    return err(400, null, -32600, 'Invalid JSON-RPC 2.0 request');
  }

  const { id, params } = msg;
  const rpcMethod: string = msg.method;

  // Notifications (no response body expected). 202 per the MCP spec.
  // Zotero's responseCodes table has no 202 entry, so the status line's
  // reason phrase comes out as "undefined" — harmless; clients ignore
  // reason phrases, and the status code itself is correct.
  if (rpcMethod.startsWith('notifications/')) {
    return [202, 'text/plain', ''];
  }

  try {
    switch (rpcMethod) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        const protocolVersion =
          typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : LATEST_PROTOCOL_VERSION;
        return ok(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: 'zotseek',
            version: Zotero.ZotSeek?.info?.version || 'unknown',
          },
        });
      }
      case 'ping':
        return ok(id, {});
      case 'tools/list':
        return ok(id, { tools: TOOL_DEFINITIONS });
      case 'tools/call':
        return callTool(id, params);
      default:
        return err(200, id, -32601, `Method not found: ${rpcMethod}`);
    }
  } catch (e: any) {
    return err(200, id, -32603, e?.message || 'Internal error');
  }
}

/**
 * Endpoint constructor for Zotero.Server.Endpoints. Plain constructor with
 * explicit prototype — the shape Zotero's own endpoints use, and the most
 * reliable under the esbuild IIFE bundle (pitfall #6).
 */
export function ZotSeekMCPEndpoint(this: any) {}
ZotSeekMCPEndpoint.prototype = {
  // GET and DELETE are listed only so they reach init and get a 405: Zotero
  // answers 400 itself for a method missing here (issue #71).
  supportedMethods: ['POST', 'GET', 'DELETE'],
  supportedDataTypes: ['application/json'],
  permitBookmarklet: false,
  init: handleMcpRequest,
};
