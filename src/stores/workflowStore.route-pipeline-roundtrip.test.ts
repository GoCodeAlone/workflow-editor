import { beforeEach, describe, expect, it } from 'vitest';
import { useWorkflowStore } from './workflowStore.ts';
import type { WorkflowConfig } from '../types/workflow.ts';

type Route = {
  method: string;
  path: string;
  handler: string;
  pipeline?: { steps: Array<{ name: string; type: string }> };
};

function sharedHandlerConfig(): WorkflowConfig {
  return {
    modules: [
      { name: 'server', type: 'http.server', config: { address: ':8080' } },
      { name: 'router', type: 'http.router' },
      { name: 'handler', type: 'api.query' },
    ],
    workflows: {
      http: {
        server: 'server', router: 'router',
        routes: [
          { method: 'GET', path: '/one', handler: 'handler',
            pipeline: { steps: [{ name: 'first', type: 'set' }] } },
          { method: 'GET', path: '/two', handler: 'handler',
            pipeline: { steps: [{ name: 'second', type: 'set' }] } },
        ],
      },
    },
    triggers: {},
  };
}

// Compare route identity and step identity without unrelated schema-default config.
function routeProjection(config: WorkflowConfig) {
  const http = config.workflows.http as { routes: Route[] };
  expect(Array.isArray(http?.routes)).toBe(true);
  return http.routes.map((route) => ({
    method: route.method, path: route.path, handler: route.handler,
    steps: route.pipeline?.steps.map(({ name, type }) => ({ name, type })),
  })).sort((a, b) => a.path.localeCompare(b.path));
}

function outgoingTargets(sourceName: string, edgeType: string) {
  const { nodes, edges } = useWorkflowStore.getState();
  const source = nodes.find((node) => node.data.label === sourceName);
  expect(source).toBeDefined();
  return edges.filter((edge) => edge.source === source!.id && edge.data?.edgeType === edgeType)
    .map((edge) => {
      const target = nodes.find((node) => node.id === edge.target);
      expect(target).toBeDefined();
      return { name: target!.data.label, type: target!.data.moduleType };
    }).sort((a, b) => a.name.localeCompare(b.name));
}

function expectImportedHTTPEdges() {
  const { nodes, edges } = useWorkflowStore.getState();
  const labels = new Map(nodes.map((node) => [node.id, node.data.label]));
  expect(edges.filter((edge) => edge.data?.edgeType === 'http-route').map((edge) => ({
    source: labels.get(edge.source), target: labels.get(edge.target),
    kind: edge.data?.edgeType, label: edge.data?.label,
  }))).toEqual([
    { source: 'server', target: 'router', kind: 'http-route', label: 'http' },
    { source: 'router', target: 'handler', kind: 'http-route', label: 'GET /one' },
  ]);
  expect(edges.filter((edge) => edge.data?.edgeType === 'dependency')).toEqual([]);
}

function exportReconstructedConfig(): WorkflowConfig {
  const importedWorkflows = useWorkflowStore.getState().importedWorkflows;
  const exported = useWorkflowStore.getState().exportToConfig();
  // The actual store fallback assigns importedWorkflows directly. Reject that
  // path, including reuse of its HTTP object, before checking route contents.
  expect(exported.workflows).not.toBe(importedWorkflows);
  expect(exported.workflows.http).not.toBe(importedWorkflows.http);
  return exported;
}

describe('workflow store route pipeline round trip', () => {
  beforeEach(() => {
    useWorkflowStore.getState().clearCanvas();
  });

  it('imports both distinct pipelines under one api.query handler', () => {
    const config = sharedHandlerConfig();
    const expected = routeProjection(config);
    useWorkflowStore.getState().importFromConfig(config);
    expectImportedHTTPEdges();
    expect(outgoingTargets('handler', 'pipeline-flow')).toEqual([
      { name: 'first', type: 'step.set' },
      { name: 'second', type: 'step.set' },
    ]);
    const handler = useWorkflowStore.getState().nodes.find((node) => node.data.label === 'handler');
    const routes = handler!.data.handlerRoutes as Route[];
    expect(routes.map((route) => ({
      method: route.method, path: route.path, handler: 'handler',
      steps: route.pipeline?.steps.map(({ name, type }) => ({ name, type })),
    })).sort((a, b) => a.path.localeCompare(b.path))).toEqual(expected);
  });

  it('preserves each GET route pipeline through export and reimport', () => {
    const config = sharedHandlerConfig();
    const expected = routeProjection(config);
    useWorkflowStore.getState().importFromConfig(config);
    expectImportedHTTPEdges();
    const firstExport = exportReconstructedConfig();
    // Soft checks deliberately allow the actual reimport to run after a first-export RED.
    expect.soft(routeProjection(firstExport), 'first export route pipelines').toEqual(expected);
    expect.soft(firstExport.modules.map(({ name }) => name).sort(), 'no leaked route steps')
      .toEqual(['handler', 'router', 'server']);

    useWorkflowStore.getState().clearCanvas();
    useWorkflowStore.getState().importFromConfig(firstExport);
    expectImportedHTTPEdges();
    expect.soft(outgoingTargets('handler', 'pipeline-flow'), 'reimported pipeline chains').toEqual([
      { name: 'first', type: 'step.set' },
      { name: 'second', type: 'step.set' },
    ]);
    const secondExport = exportReconstructedConfig();
    expect.soft(routeProjection(secondExport), 'second export route pipelines').toEqual(expected);
    expect.soft(secondExport.modules.map(({ name }) => name).sort(), 'reimport preserves module identities')
      .toEqual(['handler', 'router', 'server']);
    expect.soft(routeProjection(config), 'input fixture was not rewritten').toEqual(expected);
  });

  it('preserves router fan-out to distinct handlers through export and reimport', () => {
    const config = sharedHandlerConfig();
    config.modules.push({ name: 'other-handler', type: 'api.command' });
    const http = config.workflows.http as { routes: Route[] };
    http.routes[1].handler = 'other-handler';
    const expected = routeProjection(config);
    useWorkflowStore.getState().importFromConfig(config);
    for (let pass = 0; pass < 2; pass++) {
      expect(outgoingTargets('router', 'http-route')).toEqual([
        { name: 'handler', type: 'api.query' },
        { name: 'other-handler', type: 'api.command' },
      ]);
      const output = exportReconstructedConfig();
      expect(routeProjection(output)).toEqual(expected);
      if (pass === 0) {
        useWorkflowStore.getState().clearCanvas();
        useWorkflowStore.getState().importFromConfig(output);
      }
    }
  });

  it('preserves ordinary dependency fan-out through export and reimport', () => {
    const config: WorkflowConfig = {
      modules: [
        { name: 'database', type: 'database.sql' },
        { name: 'left', type: 'api.query', dependsOn: ['database'] },
        { name: 'right', type: 'api.query', dependsOn: ['database'] },
      ],
      workflows: {}, triggers: {},
    };
    useWorkflowStore.getState().importFromConfig(config);
    for (let pass = 0; pass < 2; pass++) {
      expect(outgoingTargets('database', 'dependency')).toEqual([
        { name: 'left', type: 'api.query' },
        { name: 'right', type: 'api.query' },
      ]);
      const exported = useWorkflowStore.getState().exportToConfig();
      expect(exported.modules.map(({ name }) => name).sort()).toEqual(['database', 'left', 'right']);
      for (const name of ['left', 'right']) {
        expect(exported.modules.find((module) => module.name === name)?.dependsOn).toEqual(['database']);
      }
      if (pass === 0) {
        useWorkflowStore.getState().clearCanvas();
        useWorkflowStore.getState().importFromConfig(exported);
      }
    }
  });
});
