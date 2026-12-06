import { describe, expect, it } from 'vitest';
import type { Edge } from '@xyflow/react';
import { configToNodes, nodesToConfig, parseYaml } from './serialization.ts';
import type { WorkflowConfig } from '../types/workflow.ts';
import type { WorkflowNode } from '../stores/workflowStore.ts';

function fixture(count = 2) {
  const config: WorkflowConfig = {
    modules: [
      { name: 'server', type: 'http.server' },
      { name: 'router', type: 'http.router' },
      { name: 'handler', type: 'api.query' },
    ],
    workflows: { http: { server: 'server', router: 'router', routes:
      Array.from({ length: count }, (_, i) => ({
        method: 'GET', path: `/route-${i}`, handler: 'handler',
        pipeline: { steps: [
          { name: `first-${i}`, type: 'set', config: { value: i } },
          { name: `last-${i}`, type: 'set', config: { value: i + 1 } },
        ] },
      })),
    } }, triggers: {},
  };
  const graph = configToNodes(config);
  const handler = graph.nodes.find(n => n.data.label === 'handler')!;
  const steps = graph.nodes.filter(n => n.data.pipelineHandlerId === handler.id);
  return { config, ...graph, handler, steps };
}

function routes(config: WorkflowConfig) {
  return (config.workflows.http as { routes: Array<{
    path: string; method: string; handler: string;
    pipeline: { steps: Array<{ name: string }> };
  }> }).routes;
}

function flow(source: string, target: string): Edge {
  return { id: `test-${source}-${target}`, source, target, data: { edgeType: 'pipeline-flow' } };
}

describe('route-attached graph compatibility', () => {
  it('binds every chain internally while emitting only existing YAML fields', () => {
    const g = fixture();
    expect(new Set(g.handler.data.handlerRoutes!.map(r => r.pipelineRouteId)).size).toBe(2);
    const output = nodesToConfig(g.nodes, g.edges);
    expect(output.workflows).toEqual(g.config.workflows);
    expect(output.modules.map(m => m.name)).toEqual(['server', 'router', 'handler']);
    expect(JSON.stringify(output)).not.toContain('pipelineRouteId');
    expect(JSON.stringify(output)).not.toContain('pipelineHandlerId');
  });

  it('preserves route identity across reorder, method/path edits and handler rename', () => {
    const g = fixture();
    g.handler.data.handlerRoutes!.reverse();
    Object.assign(g.handler.data.handlerRoutes![0], { method: 'POST', path: '/edited' });
    g.handler.data.label = 'renamed';
    const output = routes(nodesToConfig(g.nodes, g.edges));
    expect(output.map(r => [r.method, r.path, r.handler, r.pipeline.steps.map(s => s.name)])).toEqual([
      ['POST', '/edited', 'renamed', ['first-1', 'last-1']],
      ['GET', '/route-0', 'renamed', ['first-0', 'last-0']],
    ]);
  });

  it('supports a saved metadata-free single route and linear chain', () => {
    const g = fixture(1);
    for (const node of g.nodes) {
      delete node.data.pipelineHandlerId;
      delete node.data.pipelineRouteId;
      node.data.handlerRoutes?.forEach(r => { delete r.pipelineRouteId; });
    }
    expect(nodesToConfig(g.nodes, g.edges).workflows).toEqual(g.config.workflows);
  });

  it('supports a single old chain with only an edge-derived route', () => {
    const g = fixture(1);
    delete g.handler.data.handlerRoutes;
    g.steps.forEach(n => { delete n.data.pipelineRouteId; });
    expect(nodesToConfig(g.nodes, g.edges).workflows).toEqual(g.config.workflows);
  });

  it('preserves an unambiguous old graph whose server-router HTTP edge was deduplicated', () => {
    const g = fixture(1);
    const serverEdge = g.edges.find(e => e.data?.label === 'http')!;
    serverEdge.data = { edgeType: 'dependency' };
    g.handler.data.handlerRoutes!.forEach(r => { delete r.pipelineRouteId; });
    g.steps.forEach(n => { delete n.data.pipelineRouteId; });
    const output = nodesToConfig(g.nodes, g.edges);
    expect(output.workflows).toEqual(g.config.workflows);
    expect(output.modules.find(m => m.name === 'router')!.dependsOn).toEqual(['server']);
  });

  for (const kind of ['competing-server', 'foreign-router', 'missing-routes', 'middleware', 'multiple-typed-servers', 'invalid-typed-server']) {
    it(`refuses ambiguous old HTTP topology: ${kind}`, () => {
      const g = fixture(1);
      const serverEdge = g.edges.find(e => e.data?.label === 'http')!;
      if (kind === 'multiple-typed-servers') {
        g.edges.push({ ...serverEdge, id: 'duplicate-http' });
      } else if (kind === 'invalid-typed-server') {
        serverEdge.source = g.handler.id;
      } else {
        serverEdge.data = { edgeType: 'dependency' };
        if (kind === 'competing-server') {
          const server = g.nodes.find(n => n.id === serverEdge.source)!;
          g.nodes.push({ ...server, id: 'other-server', data: { ...server.data, label: 'other-server' } });
          g.edges.push({ ...serverEdge, id: 'other-dependency', source: 'other-server' });
        } else if (kind === 'foreign-router') {
          g.edges.find(e => e.data?.edgeType === 'http-route')!.source = 'other-router';
        } else if (kind === 'missing-routes') {
          g.edges = g.edges.filter(e => e.data?.edgeType !== 'http-route');
        } else {
          g.edges.push({ id: 'middleware', source: serverEdge.target, target: g.handler.id, data: { edgeType: 'middleware-chain' } });
        }
      }
      expect(() => nodesToConfig(g.nodes, g.edges)).toThrow('unambiguous route association');
    });
  }

  it('allows a new untagged step in a uniquely associated route chain', () => {
    const g = fixture();
    const added: WorkflowNode = { ...g.steps[0], id: 'new-step', data: {
      moduleType: 'step.set', label: 'added', config: { value: 9 },
    } };
    g.nodes.push(added);
    g.edges.push(flow(g.steps[1].id, added.id));
    const output = nodesToConfig(g.nodes, g.edges);
    expect(routes(output)[0].pipeline.steps.map(s => s.name)).toEqual(['first-0', 'last-0', 'added']);
    expect(output.modules.some(m => m.name === 'added')).toBe(false);
  });

  it('preserves the maintenance parser return shape for valid configuration', () => {
    expect(parseYaml('modules: []\nworkflows: {}\ntriggers: {}\n')).toEqual({
      modules: [], workflows: {}, triggers: {},
    });
    expect(parseYaml('modules: []\npipelines: { sample: { steps: [] } }\n')).toEqual({
      modules: [], workflows: {}, triggers: {}, pipelines: { sample: { steps: [] } },
    });
  });

  for (const [name, mutate] of Object.entries<((g: ReturnType<typeof fixture>) => void)>({
    'metadata-free multiple routes': g => {
      g.handler.data.handlerRoutes!.forEach(r => { delete r.pipelineRouteId; });
      g.steps.forEach(n => { delete n.data.pipelineRouteId; });
    },
    'duplicate route identity': g => { g.handler.data.handlerRoutes![1].pipelineRouteId = g.handler.data.handlerRoutes![0].pipelineRouteId; },
    'lost route identity': g => { delete g.handler.data.handlerRoutes![0].pipelineRouteId; },
    'removed route with surviving chain': g => { g.handler.data.handlerRoutes!.shift(); },
    'cross-route chain': g => { g.steps[1].data.pipelineRouteId = g.steps[2].data.pipelineRouteId; },
    'cross-handler ownership': g => { g.steps[0].data.pipelineHandlerId = 'other-handler'; },
    'step branch': g => { g.edges.push(flow(g.steps[0].id, g.steps[3].id)); },
    'shared successor': g => { g.edges.push(flow(g.steps[1].id, g.steps[3].id)); },
    'cycle': g => { g.edges.push(flow(g.steps[1].id, g.steps[0].id)); },
    'dangling target': g => { g.nodes = g.nodes.filter(n => n.id !== g.steps[1].id); },
    'disconnected annotated step': g => { g.edges = g.edges.filter(e => e.target !== g.steps[1].id); },
    'disconnected step retaining only route identity': g => {
      delete g.steps[1].data.pipelineHandlerId;
      g.edges = g.edges.filter(e => e.target !== g.steps[1].id);
    },
    'unrooted step cycle': g => {
      g.edges = g.edges.filter(e => e.source !== g.handler.id);
      g.edges.push(flow(g.steps[1].id, g.steps[0].id));
    },
  })) {
    it(`refuses ${name} without exporting a guessed route`, () => {
      const g = fixture();
      mutate(g);
      expect(() => nodesToConfig(g.nodes, g.edges)).toThrow('unambiguous route association');
    });
  }
});
