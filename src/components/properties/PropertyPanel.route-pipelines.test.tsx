import { beforeEach, expect, it } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import PropertyPanel from './PropertyPanel.tsx';
import { useWorkflowStore } from '../../stores/workflowStore.ts';
import { useModuleSchemaStore } from '../../stores/moduleSchemaStore.ts';

beforeEach(() => {
  useWorkflowStore.getState().clearCanvas();
  // Existing maintenance API supplies static schemas without a network fetch.
  useModuleSchemaStore.getState().loadSchemas({});
  useModuleSchemaStore.setState({ services: [], servicesLoaded: true });
});

it('shows each canvas chain under its own route and retains identity through route editing', () => {
  act(() => {
    useWorkflowStore.getState().importFromConfig({
      modules: [ { name: 'server', type: 'http.server' }, { name: 'router', type: 'http.router' },
        { name: 'handler', type: 'api.query' } ],
      workflows: { http: { server: 'server', router: 'router', routes: [
        { method: 'GET', path: '/one', handler: 'handler', pipeline: { steps: [{ name: 'first', type: 'set' }] } },
        { method: 'GET', path: '/two', handler: 'handler', pipeline: { steps: [{ name: 'second', type: 'set' }] } },
      ] } }, triggers: {},
    });
    useWorkflowStore.getState().setSelectedNode(useWorkflowStore.getState().nodes.find(n => n.data.label === 'handler')!.id);
  });
  render(<PropertyPanel />);
  for (const [path, expected, excluded] of [['/one', 'first', 'second'], ['/two', 'second', 'first']]) {
    const row = screen.getByText(path).parentElement!.parentElement!;
    expect(within(row).getByText(expected)).toBeInTheDocument();
    expect(within(row).queryByText(excluded)).toBeNull();
  }
  const before = useWorkflowStore.getState().nodes.find(n => n.data.label === 'handler')!.data.handlerRoutes![0].pipelineRouteId;
  fireEvent.click(screen.getAllByTitle('Edit route')[0]);
  fireEvent.change(screen.getByDisplayValue('/one'), { target: { value: '/changed' } });
  fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));
  expect(useWorkflowStore.getState().nodes.find(n => n.data.label === 'handler')!.data.handlerRoutes![0].pipelineRouteId).toBe(before);
  const output = useWorkflowStore.getState().exportToConfig();
  expect((output.workflows.http as { routes: Array<{ path: string; pipeline: { steps: Array<{ name: string }> } }> }).routes
    .map(r => [r.path, r.pipeline.steps.map(s => s.name)])).toEqual([
      ['/changed', ['first']], ['/two', ['second']],
    ]);
});
