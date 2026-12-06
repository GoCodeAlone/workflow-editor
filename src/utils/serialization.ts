import yaml from 'js-yaml';
import type { Edge } from '@xyflow/react';
import type { WorkflowNode } from '../stores/workflowStore.ts';
import type {
  ModuleConfig,
  WorkflowConfig,
  WorkflowEdgeData,
  WorkflowEdgeType,
  HTTPWorkflowConfig,
  MessagingWorkflowConfig,
  StateMachineWorkflowConfig,
  EventWorkflowConfig,
  WorkflowTab,
  ModuleTypeInfo,
} from '../types/workflow.ts';
import { MODULE_TYPE_MAP as STATIC_MODULE_TYPE_MAP } from '../types/workflow.ts';
import { layoutNodes } from './autoLayout.ts';

function makeEdge(
  sourceId: string,
  targetId: string,
  edgeType: WorkflowEdgeType,
  label?: string,
  sourceHandle?: string,
  chainOrder?: number,
): Edge {
  const id = `e-${edgeType}-${sourceId}-${targetId}${sourceHandle ? `-${sourceHandle}` : ''}`;
  const data: WorkflowEdgeData = { edgeType, label, ...(chainOrder !== undefined ? { chainOrder } : {}) };
  const edge: Edge = { id, source: sourceId, target: targetId, data };
  if (sourceHandle) {
    edge.sourceHandle = sourceHandle;
  }
  if (label) {
    edge.label = label;
    edge.labelBgStyle = { fill: '#1e1e2e', fillOpacity: 0.9 };
  }
  return edge;
}

export function extractWorkflowEdges(
  workflows: Record<string, unknown>,
  nameToId: Record<string, string>,
): Edge[] {
  const edges: Edge[] = [];
  const edgeSet = new Set<string>(); // dedup key: "source->target:type"

  function addEdge(source: string, target: string, type: WorkflowEdgeType, label: string, chainOrder?: number) {
    const key = `${source}->${target}:${type}`;
    if (!edgeSet.has(key)) {
      edgeSet.add(key);
      edges.push(makeEdge(source, target, type, label, undefined, chainOrder));
    }
  }

  // Detect workflow types by their properties, not key names.
  // This handles configs like "http-admin", "http-api", "messaging-orders", etc.
  for (const [, wfValue] of Object.entries(workflows)) {
    const wf = wfValue as Record<string, unknown>;
    if (!wf || typeof wf !== 'object') continue;

    // HTTP workflow: has router + routes
    if ('router' in wf && 'routes' in wf) {
      const http = wf as unknown as HTTPWorkflowConfig;
      const serverId = http.server ? nameToId[http.server] : undefined;
      const routerId = nameToId[http.router];

      if (serverId && routerId) {
        addEdge(serverId, routerId, 'http-route', 'http');
      }

      if (http.routes && routerId) {
        // Collect unique middleware chains and direct routes.
        // Many routes share the same middleware set — deduplicate edges.
        for (const route of http.routes) {
          const handlerId = nameToId[route.handler];

          if (route.middlewares && route.middlewares.length > 0) {
            const mwIds = route.middlewares
              .map((mw) => nameToId[mw])
              .filter((id): id is string => !!id);

            if (mwIds.length > 0) {
              const chainLength = mwIds.length;
              // Router to first middleware
              addEdge(routerId, mwIds[0], 'middleware-chain', 'middleware', 1);
              // Chain middlewares together
              for (let i = 0; i < mwIds.length - 1; i++) {
                addEdge(mwIds[i], mwIds[i + 1], 'middleware-chain', 'chain', i + 2);
              }
              // Last middleware to handler
              if (handlerId) {
                addEdge(mwIds[mwIds.length - 1], handlerId, 'middleware-chain', 'handler', chainLength + 1);
              }
            }
          } else if (handlerId) {
            // No middleware — direct route edge
            addEdge(routerId, handlerId, 'http-route', `${route.method} ${route.path}`);
          }
        }
      }
    }

    // Messaging workflow: has broker + subscriptions
    if ('broker' in wf && 'subscriptions' in wf) {
      const messaging = wf as unknown as MessagingWorkflowConfig;
      const brokerId = nameToId[messaging.broker];
      if (messaging.subscriptions) {
        for (const sub of messaging.subscriptions) {
          const handlerId = nameToId[sub.handler];
          if (brokerId && handlerId) {
            addEdge(brokerId, handlerId, 'messaging-subscription', `topic: ${sub.topic}`);
          }
        }
      }
    }

    // State machine workflow: has engine + definitions
    if ('engine' in wf && 'definitions' in wf) {
      const sm = wf as unknown as StateMachineWorkflowConfig;
      const engineId = nameToId[sm.engine];
      if (sm.definitions && engineId) {
        for (const def of sm.definitions) {
          const defModId = nameToId[def.name];
          if (defModId) {
            addEdge(engineId, defModId, 'statemachine', def.name);
          }
        }
      }
    }

    // Event workflow: has processor
    if ('processor' in wf) {
      const evt = wf as unknown as EventWorkflowConfig;
      const processorId = nameToId[evt.processor];
      if (processorId) {
        if (evt.handlers) {
          for (const h of evt.handlers) {
            const hId = nameToId[h];
            if (hId) addEdge(processorId, hId, 'event', 'handler');
          }
        }
        if (evt.adapters) {
          for (const a of evt.adapters) {
            const aId = nameToId[a];
            if (aId) addEdge(processorId, aId, 'event', 'adapter');
          }
        }
      }
    }
  }

  return edges;
}

interface RoutePipelineChain {
  routeId?: string;
  steps: WorkflowNode[];
}

function invalidRoutePipeline(): never {
  throw new Error('Route pipelines require distinct, linear chains with an unambiguous route association');
}

/** Resolve graph chains without flattening branches or sharing a chain between routes. */
export function buildPipelineChains(pipelineFlowEdges: Edge[], nodes: WorkflowNode[]): Map<string, RoutePipelineChain[]> {
  const chains = new Map<string, RoutePipelineChain[]>();
  const nodeMap = new Map(nodes.map((node) => [node.id, node]));
  const handlerTypes = new Set(['api.query', 'api.command']);
  const chainStarts: Edge[] = [];
  const nextStep = new Map<string, string>();
  const incoming = new Set<string>();
  const routeEdges: Edge[] = [];
  for (const edge of pipelineFlowEdges) {
    const sourceNode = nodeMap.get(edge.source);
    const targetNode = nodeMap.get(edge.target);
    if (!sourceNode || !targetNode || sourceNode.data.synthesized || targetNode.data.synthesized ||
        !targetNode.data.moduleType.startsWith('step.') || incoming.has(edge.target)) invalidRoutePipeline();
    incoming.add(edge.target);
    routeEdges.push(edge);
    if (handlerTypes.has(sourceNode.data.moduleType)) {
      chainStarts.push(edge);
    } else {
      if (!sourceNode.data.moduleType.startsWith('step.') || nextStep.has(edge.source)) invalidRoutePipeline();
      nextStep.set(edge.source, edge.target);
    }
  }
  const consumed = new Set<string>();
  for (const startEdge of chainStarts) {
    const handlerId = startEdge.source;
    const steps: WorkflowNode[] = [];
    let routeId: string | undefined;
    let currentId: string | undefined = startEdge.target;
    while (currentId) {
      if (consumed.has(currentId)) invalidRoutePipeline();
      consumed.add(currentId);
      const node = nodeMap.get(currentId)!;
      if (node.data.pipelineHandlerId !== undefined && node.data.pipelineHandlerId !== handlerId) invalidRoutePipeline();
      const id = node.data.pipelineRouteId;
      if (id !== undefined) {
        if (typeof id !== 'string' || !id || (routeId !== undefined && routeId !== id)) invalidRoutePipeline();
        routeId = id;
      }
      steps.push(node);
      currentId = nextStep.get(currentId);
    }
    const handlerChains = chains.get(handlerId) ?? [];
    if (handlerChains.some((chain) => chain.routeId === routeId)) invalidRoutePipeline();
    handlerChains.push({ routeId, steps });
    chains.set(handlerId, handlerChains);
  }
  // Do not turn disconnected route steps or unrooted graph edges into modules.
  if (routeEdges.some((edge) => !consumed.has(edge.target)) ||
      nodes.some((node) => (node.data.pipelineHandlerId !== undefined || node.data.pipelineRouteId !== undefined) &&
        !consumed.has(node.id))) invalidRoutePipeline();
  return chains;
}

/** Metadata-free saved graphs are supported only for one chain and one route. */
export function matchRoutePipelineChains(chains: RoutePipelineChain[], routes: Array<{ pipelineRouteId?: string }>): Map<number, WorkflowNode[]> {
  const matched = new Map<number, WorkflowNode[]>();
  for (const chain of chains) {
    const candidates = chain.routeId === undefined
      ? (chains.length === 1 && routes.length === 1 ? [0] : [])
      : routes.flatMap((route, index) => route.pipelineRouteId === chain.routeId ? [index] : []);
    if (candidates.length !== 1 || matched.has(candidates[0])) invalidRoutePipeline();
    matched.set(candidates[0], chain.steps);
  }
  return matched;
}

export function nodesToConfig(
  nodes: WorkflowNode[],
  edges: Edge[],
  moduleTypeMap: Record<string, ModuleTypeInfo> = STATIC_MODULE_TYPE_MAP,
): WorkflowConfig {
  // Filter out synthesized conditional nodes
  const realNodes = nodes.filter((n) => !n.data.synthesized);

  const dependencyEdges: Edge[] = [];
  const httpRouteEdges: Edge[] = [];
  const messagingEdges: Edge[] = [];
  const conditionalEdges: Edge[] = [];
  const middlewareChainEdges: Edge[] = [];
  const pipelineFlowEdges: Edge[] = [];

  for (const edge of edges) {
    const edgeData = edge.data as WorkflowEdgeData | undefined;
    const edgeType = edgeData?.edgeType ?? 'dependency';
    switch (edgeType) {
      case 'http-route':
        httpRouteEdges.push(edge);
        break;
      case 'messaging-subscription':
        messagingEdges.push(edge);
        break;
      case 'conditional':
        conditionalEdges.push(edge);
        break;
      case 'middleware-chain':
        middlewareChainEdges.push(edge);
        break;
      case 'pipeline-flow':
        pipelineFlowEdges.push(edge);
        break;
      case 'auto-wire':
        // Auto-wire edges are computed, not serialized
        break;
      default:
        dependencyEdges.push(edge);
        break;
    }
  }

  // Build pipeline chains from pipeline-flow edges
  // Retain every route's chain, including all consumed steps for module exclusion.
  const pipelineChains = buildPipelineChains(pipelineFlowEdges, nodes);
  // Step nodes that are part of pipeline-flow chains (excluded from top-level modules)
  const pipelineStepNodeIds = new Set<string>();
  for (const chains of pipelineChains.values()) {
    for (const chain of chains) {
      for (const stepNode of chain.steps) pipelineStepNodeIds.add(stepNode.id);
    }
  }

  // Build branches map from conditional edges (sourceId -> { handleId: targetName })
  const branchesMap: Record<string, Record<string, string>> = {};
  const idToName: Record<string, string> = {};
  for (const n of realNodes) idToName[n.id] = n.data.label;
  for (const edge of conditionalEdges) {
    const sourceNode = realNodes.find((n) => n.id === edge.source);
    if (!sourceNode || sourceNode.data.synthesized) continue;
    if (!branchesMap[edge.source]) branchesMap[edge.source] = {};
    const handleId = edge.sourceHandle ?? (edge.data as WorkflowEdgeData)?.label ?? 'default';
    branchesMap[edge.source][handleId] = idToName[edge.target] ?? edge.target;
  }

  // Build dependsOn from dependency edges
  const dependencyMap: Record<string, string[]> = {};
  for (const edge of dependencyEdges) {
    if (!dependencyMap[edge.target]) {
      dependencyMap[edge.target] = [];
    }
    const sourceNode = realNodes.find((n) => n.id === edge.source);
    if (sourceNode) {
      dependencyMap[edge.target].push(sourceNode.data.label);
    }
  }

  const modules: ModuleConfig[] = realNodes.filter((n) => !pipelineStepNodeIds.has(n.id)).map((node) => {
    const mod: ModuleConfig = {
      name: node.data.label,
      type: node.data.moduleType,
    };

    if (node.data.config && Object.keys(node.data.config).length > 0) {
      mod.config = { ...node.data.config };
    }

    const deps = dependencyMap[node.id];
    if (deps && deps.length > 0) {
      mod.dependsOn = deps;
    }

    const branches = branchesMap[node.id];
    if (branches && Object.keys(branches).length > 0) {
      mod.branches = branches;
    }

    // Persist canvas position so layout survives save/load
    mod.ui_position = {
      x: Math.round(node.position.x),
      y: Math.round(node.position.y),
    };

    return mod;
  });

  // Reconstruct workflows section from typed edges
  const workflows: Record<string, unknown> = {};
  const exportedPipelineHandlers = new Set<string>();

  // Reconstruct HTTP workflows
  if (httpRouteEdges.length > 0 || middlewareChainEdges.length > 0) {
    const idToName: Record<string, string> = {};
    for (const n of nodes) idToName[n.id] = n.data.label;

    // Find server->router edge (label "http")
    const serverRouterEdges = httpRouteEdges.filter(
      (e) => (e.data as WorkflowEdgeData)?.label === 'http',
    );
    if (pipelineChains.size > 0 && serverRouterEdges.length > 1) invalidRoutePipeline();
    let serverRouterEdge = serverRouterEdges[0];
    const routerRouteEdges = httpRouteEdges.filter(
      (e) => (e.data as WorkflowEdgeData)?.label !== 'http' && (e.data as WorkflowEdgeData)?.label !== 'middleware',
    );

    // Older saved graphs can omit the typed server-router edge because import
    // deduplicated it against a dependency. Recover only a unique direct-route
    // topology backed by the actual node types and edges; retain that dependency.
    if (!serverRouterEdge && pipelineChains.size > 0 && middlewareChainEdges.length === 0 &&
        routerRouteEdges.length > 0 && routerRouteEdges.length === httpRouteEdges.length) {
      const nodeById = new Map(nodes.map((node) => [node.id, node]));
      const candidates = dependencyEdges.filter((edge) =>
        nodeById.get(edge.source)?.data.moduleType === 'http.server' &&
        nodeById.get(edge.target)?.data.moduleType === 'http.router');
      if (candidates.length === 1 &&
          routerRouteEdges.every((edge) => edge.source === candidates[0].target && nodeById.has(edge.target)) &&
          [...pipelineChains.keys()].every((id) => routerRouteEdges.some((edge) => edge.target === id))) {
        serverRouterEdge = candidates[0];
      }
    }

    if (serverRouterEdge) {
      if (pipelineChains.size > 0 &&
          (nodes.find((node) => node.id === serverRouterEdge.source)?.data.moduleType !== 'http.server' ||
           nodes.find((node) => node.id === serverRouterEdge.target)?.data.moduleType !== 'http.router' ||
           routerRouteEdges.some((edge) => edge.source !== serverRouterEdge.target))) invalidRoutePipeline();
      const httpConfig: Record<string, unknown> = {
        server: idToName[serverRouterEdge.source],
        router: idToName[serverRouterEdge.target],
      };

      // Reconstruct routes from both http-route and middleware-chain edges
      const routes: Array<{ method: string; path: string; handler: string; middlewares?: string[] }> = [];

      // Direct routes (no middleware)
      for (const e of routerRouteEdges) {
        const label = (e.data as WorkflowEdgeData)?.label ?? 'GET /';
        const parts = label.split(' ', 2);
        routes.push({
          method: parts[0],
          path: parts[1] ?? '/',
          handler: idToName[e.target],
        });
      }

      // Reconstruct middleware chain routes: walk chain edges from router
      // Group chain edges by their starting route label
      if (middlewareChainEdges.length > 0) {
        // Find chain starts: edges from the router node
        const routerId = serverRouterEdge.target;
        const chainStarts = middlewareChainEdges.filter((e) => e.source === routerId);

        for (const startEdge of chainStarts) {
          const label = (startEdge.data as WorkflowEdgeData)?.label ?? '';
          // Extract method/path from label like "GET /api [1]"
          const routeMatch = label.match(/^(\S+)\s+(\S+)/);
          const method = routeMatch?.[1] ?? 'GET';
          const path = routeMatch?.[2] ?? '/';

          // Walk the chain to collect ordered middleware names
          const middlewares: string[] = [];
          let currentId = startEdge.target;
          const visited = new Set<string>();

          while (currentId && !visited.has(currentId)) {
            visited.add(currentId);
            const nodeName = idToName[currentId];
            const nodeObj = nodes.find((n) => n.id === currentId);
            const isMiddleware = nodeObj?.data.moduleType?.startsWith('http.middleware.');

            if (isMiddleware && nodeName) {
              middlewares.push(nodeName);
            }

            // Find next edge in chain from currentId
            const nextEdge = middlewareChainEdges.find(
              (e) => e.source === currentId && e.id !== startEdge.id,
            );
            if (nextEdge) {
              // Check if the target is the handler (last in chain)
              const targetNode = nodes.find((n) => n.id === nextEdge.target);
              const targetIsMiddleware = targetNode?.data.moduleType?.startsWith('http.middleware.');
              if (!targetIsMiddleware && targetNode) {
                // This is the handler
                routes.push({
                  method,
                  path,
                  handler: idToName[nextEdge.target],
                  ...(middlewares.length > 0 ? { middlewares } : {}),
                });
                break;
              }
              currentId = nextEdge.target;
            } else {
              // End of chain without explicit handler
              if (middlewares.length > 0) {
                routes.push({ method, path, handler: '', middlewares });
              }
              break;
            }
          }
        }
      }

      // Merge handlerRoutes from nodes: node-level edits take priority over edge-reconstructed routes
      const nodeRouteEntries: Array<{
        method: string;
        path: string;
        handler: string;
        middlewares?: string[];
        pipeline?: { steps: Array<{ name: string; type: string; config?: Record<string, unknown> }> };
      }> = [];
      const handlersWithNodeRoutes = new Set<string>();
      const entriesByNode = new Map<string, typeof nodeRouteEntries>();
      for (const n of nodes) {
        const hr = n.data.handlerRoutes as Array<{
          method: string;
          path: string;
          middlewares?: string[];
          pipeline?: { steps: Array<{ name: string; type: string; config?: Record<string, unknown> }> };
        }> | undefined;
        if (hr && hr.length > 0) {
          handlersWithNodeRoutes.add(n.data.label);
          const entries: typeof nodeRouteEntries = [];
          entriesByNode.set(n.id, entries);
          for (const r of hr) {
            const entry: typeof nodeRouteEntries[number] = {
              method: r.method,
              path: r.path,
              handler: n.data.label,
            };
            if (r.middlewares && r.middlewares.length > 0) entry.middlewares = r.middlewares;
            if (r.pipeline && r.pipeline.steps.length > 0) entry.pipeline = r.pipeline;
            nodeRouteEntries.push(entry);
            entries.push(entry);
          }
        }
      }
      // Attach each graph chain to its own route, never every route of a handler.
      for (const n of nodes) {
        const chains = pipelineChains.get(n.id);
        if (!chains) continue;
        const existingEntries = entriesByNode.get(n.id);
        const targets = existingEntries ?? routes.filter((route) => route.handler === n.data.label);
        const identities = existingEntries ? n.data.handlerRoutes! : targets.map(() => ({}));
        const matched = matchRoutePipelineChains(chains, identities);
        for (const [index, steps] of matched) {
          const pipeline = { steps: steps.map((step) => ({
            name: step.data.label,
            type: step.data.moduleType.replace('step.', ''),
            ...(step.data.config && Object.keys(step.data.config).length > 0 ? { config: step.data.config } : {}),
          })) };
          if (existingEntries) {
            existingEntries[index].pipeline = pipeline;
          } else {
            nodeRouteEntries.push({ ...targets[index], pipeline });
          }
        }
        if (!existingEntries) handlersWithNodeRoutes.add(n.data.label);
        exportedPipelineHandlers.add(n.id);
      }

      // Keep edge-reconstructed routes for handlers without node-level overrides, then append node-level routes
      const finalRoutes = [
        ...routes.filter((r) => !handlersWithNodeRoutes.has(r.handler)),
        ...nodeRouteEntries,
      ];

      if (finalRoutes.length > 0) {
        httpConfig.routes = finalRoutes;
      }

      workflows.http = httpConfig;
    }
  }

  if ([...pipelineChains.keys()].some((id) => !exportedPipelineHandlers.has(id))) invalidRoutePipeline();

  // Reconstruct messaging workflows
  if (messagingEdges.length > 0) {
    const idToName: Record<string, string> = {};
    for (const n of nodes) idToName[n.id] = n.data.label;

    // All messaging edges share the same broker (source)
    const brokerId = messagingEdges[0].source;
    const msgConfig: Record<string, unknown> = {
      broker: idToName[brokerId],
      subscriptions: messagingEdges.map((e) => {
        const label = (e.data as WorkflowEdgeData)?.label ?? '';
        const topic = label.startsWith('topic: ') ? label.slice(7) : label;
        return {
          topic,
          handler: idToName[e.target],
        };
      }),
    };
    workflows.messaging = msgConfig;
  }

  const triggers: Record<string, unknown> = {};

  return { modules, workflows, triggers };
}

export function configToNodes(
  config: WorkflowConfig,
  moduleTypeMap: Record<string, ModuleTypeInfo> = STATIC_MODULE_TYPE_MAP,
): {
  nodes: WorkflowNode[];
  edges: Edge[];
} {
  const nodes: WorkflowNode[] = [];
  const edges: Edge[] = [];
  const nameToId: Record<string, string> = {};

  let hasPositions = false;
  config.modules.forEach((mod, i) => {
    const id = `${mod.type.replace(/\./g, '_')}_${i + 1}`;
    nameToId[mod.name] = id;

    const info = moduleTypeMap[mod.type];
    const savedPos = mod.ui_position;
    if (savedPos) hasPositions = true;

    nodes.push({
      id,
      type: nodeComponentType(mod.type),
      position: savedPos ? { x: savedPos.x, y: savedPos.y } : { x: 0, y: 0 },
      data: {
        moduleType: mod.type,
        label: mod.name,
        config: mod.config ?? (info ? { ...info.defaultConfig } : {}),
      },
    });
  });

  // Dependency edges (labeled with source module name)
  config.modules.forEach((mod) => {
    if (mod.dependsOn) {
      const targetId = nameToId[mod.name];
      for (const dep of mod.dependsOn) {
        const sourceId = nameToId[dep];
        if (sourceId && targetId) {
          edges.push(makeEdge(sourceId, targetId, 'dependency', dep));
        }
      }
    }
  });

  // Conditional branch edges (from output handles to target modules)
  config.modules.forEach((mod) => {
    if (mod.branches) {
      const sourceId = nameToId[mod.name];
      if (!sourceId) return;
      for (const [handleId, targetName] of Object.entries(mod.branches)) {
        const targetId = nameToId[targetName];
        if (targetId) {
          edges.push(makeEdge(sourceId, targetId, 'conditional', handleId, handleId));
        }
      }
    }
  });

  // Build routes-by-handler map from HTTP workflows
  const routesByHandler: Record<string, NonNullable<WorkflowNode['data']['handlerRoutes']>> = {};
  for (const [, wfValue] of Object.entries(config.workflows)) {
    const wf = wfValue as Record<string, unknown>;
    if (!wf || typeof wf !== 'object') continue;
    if ('router' in wf && 'routes' in wf) {
      const http = wf as unknown as HTTPWorkflowConfig;
      if (http.routes) {
        for (const route of http.routes) {
          if (!routesByHandler[route.handler]) {
            routesByHandler[route.handler] = [];
          }
          const routeEntry: {
            pipelineRouteId: string;
            method: string;
            path: string;
            middlewares?: string[];
            pipeline?: { steps: Array<{ name: string; type: string; config?: Record<string, unknown> }> };
          } = {
            pipelineRouteId: `route_${routesByHandler[route.handler].length}`,
            method: route.method,
            path: route.path,
          };
          if (route.middlewares && route.middlewares.length > 0) routeEntry.middlewares = route.middlewares;
          if ((route as Record<string, unknown>).pipeline) {
            const pipelineCfg = (route as Record<string, unknown>).pipeline as {
              steps?: Array<{ name: string; type: string; config?: Record<string, unknown> }>;
            };
            if (pipelineCfg.steps && pipelineCfg.steps.length > 0) {
              routeEntry.pipeline = { steps: pipelineCfg.steps };
            }
          }
          routesByHandler[route.handler].push(routeEntry);
        }
      }
    }
  }

  // Aggregate unique middleware per router from route definitions
  const middlewareByRouter: Record<string, string[]> = {};
  for (const [, wfValue] of Object.entries(config.workflows)) {
    const wf = wfValue as Record<string, unknown>;
    if (!wf || typeof wf !== 'object') continue;
    if ('router' in wf && 'routes' in wf) {
      const http = wf as unknown as HTTPWorkflowConfig;
      const routerName = http.router;
      if (!routerName) continue;
      const seen = new Set(middlewareByRouter[routerName] ?? []);
      if (http.routes) {
        for (const route of http.routes) {
          if (route.middlewares) {
            for (const mw of route.middlewares) {
              if (!seen.has(mw)) {
                seen.add(mw);
                if (!middlewareByRouter[routerName]) middlewareByRouter[routerName] = [];
                middlewareByRouter[routerName].push(mw);
              }
            }
          }
        }
      }
    }
  }

  // Attach handlerRoutes to matching nodes
  for (const node of nodes) {
    const routes = routesByHandler[node.data.label];
    if (routes && routes.length > 0) {
      node.data.handlerRoutes = routes;
    }

    // Set router middleware chain from aggregated route middleware
    const routerMw = middlewareByRouter[node.data.label];
    if (routerMw && routerMw.length > 0) {
      node.data.config = { ...node.data.config, middlewareChain: routerMw };
    }
  }

  // Create step nodes and pipeline-flow edges from route pipeline configs
  const handlerTypes = new Set(['api.query', 'api.command']);
  let stepNodeCounter = 0;
  for (const node of nodes) {
    if (!handlerTypes.has(node.data.moduleType)) continue;
    const routes = routesByHandler[node.data.label];
    if (!routes) continue;

    for (const route of routes) {
      const routeEntry = route as { pipeline?: { steps: Array<{ name: string; type: string; config?: Record<string, unknown> }> } };
      if (!routeEntry.pipeline?.steps || routeEntry.pipeline.steps.length === 0) continue;

      let prevNodeId = node.id;
      for (let si = 0; si < routeEntry.pipeline.steps.length; si++) {
        const step = routeEntry.pipeline.steps[si];
        stepNodeCounter++;
        const stepModuleType = step.type.startsWith('step.') ? step.type : `step.${step.type}`;
        const stepNodeId = `pipeline_step_${stepNodeCounter}`;
        const stepInfo = moduleTypeMap[stepModuleType];

        const stepNode: WorkflowNode = {
          id: stepNodeId,
          type: nodeComponentType(stepModuleType),
          position: {
            x: node.position.x + 250,
            y: node.position.y + (si + 1) * 100,
          },
          data: {
            moduleType: stepModuleType,
            label: step.name,
            config: step.config ?? (stepInfo ? { ...stepInfo.defaultConfig } : {}),
            pipelineHandlerId: node.id,
            pipelineRouteId: route.pipelineRouteId,
          },
        };
        nodes.push(stepNode);

        // Create pipeline-flow edge from previous node to this step
        edges.push(makeEdge(prevNodeId, stepNodeId, 'pipeline-flow', undefined, undefined, si + 1));
        prevNodeId = stepNodeId;
      }
    }
  }

  // Workflow edges
  const workflowEdges = extractWorkflowEdges(config.workflows, nameToId);
  // Deduplicate: don't add workflow edge if an identical source-target already exists
  const existingPairs = new Set(edges.map((e) => `${e.source}->${e.target}`));
  for (const we of workflowEdges) {
    const key = `${we.source}->${we.target}`;
    if (!existingPairs.has(key)) {
      edges.push(we);
      existingPairs.add(key);
    }
  }

  // Auto-wire edges: observability modules auto-wire to the first router
  const autoWireTypes = new Set(['health.checker', 'metrics.collector', 'log.collector']);
  const routerTypes = new Set(['http.router']);
  const firstRouter = config.modules.find((m) => routerTypes.has(m.type));
  if (firstRouter) {
    const routerId = nameToId[firstRouter.name];
    if (routerId) {
      for (const mod of config.modules) {
        if (autoWireTypes.has(mod.type)) {
          const modId = nameToId[mod.name];
          if (modId) {
            const key = `${modId}->${routerId}`;
            if (!existingPairs.has(key)) {
              edges.push(makeEdge(modId, routerId, 'auto-wire', 'auto-wired'));
              existingPairs.add(key);
            }
          }
        }
      }
    }
  }

  // Apply dagre layout only when no saved positions exist
  if (!hasPositions) {
    const laid = layoutNodes(nodes, edges);
    for (let i = 0; i < nodes.length; i++) {
      nodes[i].position = laid[i].position;
    }
  }

  return { nodes, edges };
}

export function nodeComponentType(moduleType: string): string {
  if (moduleType.startsWith('conditional.')) return 'conditionalNode';
  if (moduleType.startsWith('http.middleware.')) return 'middlewareNode';
  if (moduleType === 'http.server') return 'httpNode';
  if (moduleType.startsWith('http.')) return 'httpRouterNode';
  if (moduleType === 'api.handler') return 'httpRouterNode';
  if (moduleType.startsWith('messaging.')) return 'messagingNode';
  if (moduleType.startsWith('statemachine.') || moduleType.startsWith('state.')) return 'stateMachineNode';
  if (moduleType === 'scheduler.modular') return 'schedulerNode';
  if (moduleType === 'notification.slack' || moduleType === 'storage.s3') return 'integrationNode';
  if (moduleType === 'observability.otel') return 'infrastructureNode';
  if (moduleType.startsWith('step.')) return 'integrationNode';
  return 'infrastructureNode';
}

export function configToYaml(config: WorkflowConfig): string {
  return yaml.dump(config, { lineWidth: -1, noRefs: true, sortKeys: false });
}

export function parseYaml(text: string): WorkflowConfig {
  const parsed = yaml.load(text) as Record<string, unknown>;
  const config: WorkflowConfig = {
    modules: (parsed.modules ?? []) as ModuleConfig[],
    workflows: (parsed.workflows ?? {}) as Record<string, unknown>,
    triggers: (parsed.triggers ?? {}) as Record<string, unknown>,
  };
  if (parsed.pipelines) {
    config.pipelines = parsed.pipelines as Record<string, unknown>;
  }
  return config;
}

// Extract conditional branch points from state machine workflow definitions
export function extractStateMachineBranches(
  workflows: Record<string, unknown>,
  nameToId: Record<string, string>,
): { nodes: WorkflowNode[]; edges: Edge[] } {
  const newNodes: WorkflowNode[] = [];
  const newEdges: Edge[] = [];

  const sm = workflows.statemachine as StateMachineWorkflowConfig | undefined;
  if (!sm?.definitions) return { nodes: newNodes, edges: newEdges };

  for (const def of sm.definitions) {
    const states = def.states as Record<string, { transitions?: Record<string, string> }> | undefined;
    if (!states) continue;

    for (const [stateName, stateConfig] of Object.entries(states)) {
      const transitions = stateConfig?.transitions;
      if (!transitions || Object.keys(transitions).length <= 1) continue;

      // Multiple outgoing transitions = branch point
      const branchId = `synth_branch_${stateName}_${Date.now()}`;
      const sourceId = nameToId[stateName];
      if (!sourceId) continue;

      const branchNode: WorkflowNode = {
        id: branchId,
        type: 'conditionalNode',
        position: { x: 0, y: 0 },
        data: {
          moduleType: 'conditional.switch',
          label: `${stateName} branch`,
          config: {
            expression: stateName,
            cases: Object.keys(transitions),
          },
          synthesized: true,
        },
      };

      newNodes.push(branchNode);
      newEdges.push(makeEdge(sourceId, branchId, 'statemachine', `branch: ${stateName}`));

      for (const [eventName, targetState] of Object.entries(transitions)) {
        const targetId = nameToId[targetState];
        if (targetId) {
          newEdges.push(makeEdge(branchId, targetId, 'conditional', `transition: ${eventName}`));
        }
      }
    }
  }

  return { nodes: newNodes, edges: newEdges };
}

// Multi-workflow export: all tabs as a single YAML with `workflows` top-level array
export function nodesToMultiConfig(
  tabs: WorkflowTab[],
  moduleTypeMap: Record<string, ModuleTypeInfo> = STATIC_MODULE_TYPE_MAP,
): string {
  const multiConfig = {
    workflows: tabs.map((tab) => {
      const config = nodesToConfig(
        tab.nodes as WorkflowNode[],
        tab.edges,
        moduleTypeMap,
      );
      return {
        name: tab.name,
        ...config,
      };
    }),
  };
  return yaml.dump(multiConfig, { lineWidth: -1, noRefs: true, sortKeys: false });
}

// Multi-workflow import: parse YAML with `workflows` array into tabs
interface MultiWorkflowEntry {
  name?: string;
  modules?: ModuleConfig[];
  workflows?: Record<string, unknown>;
  triggers?: Record<string, unknown>;
}

export function multiConfigToTabs(
  yamlContent: string,
  moduleTypeMap: Record<string, ModuleTypeInfo> = STATIC_MODULE_TYPE_MAP,
): WorkflowTab[] {
  const parsed = yaml.load(yamlContent) as { workflows?: MultiWorkflowEntry[] };
  const entries = parsed?.workflows ?? [];

  return entries.map((entry, i) => {
    const config: WorkflowConfig = {
      modules: (entry.modules ?? []) as ModuleConfig[],
      workflows: (entry.workflows ?? {}) as Record<string, unknown>,
      triggers: (entry.triggers ?? {}) as Record<string, unknown>,
    };
    const { nodes, edges } = configToNodes(config, moduleTypeMap);
    return {
      id: `imported-${i}-${Date.now()}`,
      name: entry.name || `Workflow ${i + 1}`,
      nodes,
      edges,
      undoStack: [],
      redoStack: [],
      dirty: false,
    };
  });
}
