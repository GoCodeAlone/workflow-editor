import type { Edge } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useModuleSchemaStore } from '../stores/moduleSchemaStore.ts';
import type { WorkflowNode } from '../stores/workflowStore.ts';
import { configToNodes, configToYaml, nodesToConfig, parseYaml } from './serialization.ts';

// Graph data only. Conditional routes and dependencies describe topology here,
// with no assumption about execution, scheduling or canvas handle rendering.
const legacy = `
modules:
  - name: split
    type: conditional.fixture
    config: { field: kind }
    branches: { left: alpha, right: beta }
  - { name: alpha, type: fixture.arm }
  - { name: beta, type: fixture.arm }
  - { name: join, type: fixture.join, dependsOn: [alpha, beta] }
`;

function schema(type: string, inputs: string[], outputs: string[]) {
  const port = (name: string) => ({ name, handleId: name, type: 'string' });
  return {
    type, label: type, category: 'integration', configFields: [],
    ioSignature: { inputs: inputs.map(port), outputs: outputs.map(port) },
  };
}

const previous = useModuleSchemaStore.getState();
beforeEach(() => {
  previous.resetSchemaState();
  previous.loadSchemas({
    'conditional.fixture': schema('conditional.fixture', [], ['left', 'right']),
    'fixture.arm': schema('fixture.arm', ['in', 'feedback'], ['out']),
    'fixture.join': schema('fixture.join', ['first', 'second'], ['result']),
  });
});
afterEach(() => useModuleSchemaStore.setState(previous, true));

type Graph = ReturnType<typeof configToNodes>;

function connections({ nodes, edges }: Graph) {
  const labels = new Map(nodes.map(n => [n.id, n.data.label]));
  return edges.map(e => [
    e.data?.edgeType, labels.get(e.source), e.sourceHandle, labels.get(e.target), e.targetHandle,
  ]).sort((a, b) => String(a).localeCompare(String(b)));
}

function diamond() {
  const types = useModuleSchemaStore.getState().moduleTypeMap;
  const config = parseYaml(legacy);
  const { nodes } = configToNodes(config, types);
  const [split, alpha, beta, join] = nodes;
  function link(from: WorkflowNode, output: number, to: WorkflowNode, input: number): Edge {
    return {
      id: from.id + '-' + to.id, source: from.id, target: to.id,
      data: { edgeType: from === split ? 'conditional' : 'dependency' },
      sourceHandle: types[from.data.moduleType].ioSignature!.outputs[output].handleId,
      targetHandle: types[to.data.moduleType].ioSignature!.inputs[input].handleId,
    };
  }
  const edges = [link(split, 0, alpha, 0), link(split, 1, beta, 0), link(alpha, 0, join, 0), link(beta, 0, join, 1)];
  expect(connections({ nodes, edges })).toEqual([
    ['conditional', 'split', 'left', 'alpha', 'in'],
    ['conditional', 'split', 'right', 'beta', 'in'],
    ['dependency', 'alpha', 'out', 'join', 'first'],
    ['dependency', 'beta', 'out', 'join', 'second'],
  ]);
  const save = (links: Edge[]) => nodesToConfig(nodes, links, types, config);
  return { nodes, edges, types, save, feedback: link(join, 0, alpha, 1) };
}

describe('legacy serialization controls', () => {
  it('round-trips the original branches and dependsOn without named input handles', () => {
    const types = useModuleSchemaStore.getState().moduleTypeMap;
    const config = parseYaml(legacy);
    const { nodes, edges } = configToNodes(config, types);
    expect(edges).toHaveLength(4);
    expect(parseYaml(configToYaml(nodesToConfig(nodes, edges, types, config)))).toEqual(config);
  });

  it('round-trips a linear HTTP pipeline and refuses a named diamond in either edge order', () => {
    const config = parseYaml(`
modules:
  - { name: server, type: http.server }
  - { name: router, type: http.router }
  - { name: handler, type: api.query }
workflows:
  http:
    server: server
    router: router
    routes:
      - method: GET
        path: /fixture
        handler: handler
        pipeline:
          steps:
            - { name: split, type: set, config: { values: { stage: split } } }
            - { name: alpha, type: set, config: { values: { stage: alpha } } }
            - { name: beta, type: set, config: { values: { stage: beta } } }
            - { name: join, type: set, config: { values: { stage: join } } }
`);
    const { nodes, edges } = configToNodes(config);
    const flow = edges.filter(e => e.data?.edgeType === 'pipeline-flow');
    expect(flow).toHaveLength(4);
    const save = (links: Edge[]) => nodesToConfig(nodes, links, undefined, config);
    expect(parseYaml(configToYaml(save(edges))).workflows).toEqual(config.workflows);
    const [, left, middle, right] = flow;
    const fork = [
      ...edges.filter(e => !flow.includes(e)), flow[0],
      { ...left, sourceHandle: 'left' },
      { ...middle, source: left.source, sourceHandle: 'right' },
      { ...right, id: 'alpha-join', source: left.target, targetHandle: 'first' },
      { ...right, targetHandle: 'second' },
    ];
    for (const order of [fork, [...fork].reverse()]) {
      expect(() => save(order)).toThrow(/distinct, linear chains/);
    }
  });
});

// Desired named graph properties. These assertions expose gaps in the current
// module projection without specifying a new YAML field or a runtime contract.
describe('named graph serialization requirements', () => {
  it('preserves both ends of all four named connections across YAML', () => {
    const graph = diamond();
    const parsed = parseYaml(configToYaml(graph.save(graph.edges)));
    expect(connections(configToNodes(parsed, graph.types))).toEqual(connections(graph));
  });

  it('produces stable YAML when equivalent named edges arrive in reverse order', () => {
    const { save, edges, types } = diamond();
    const forward = configToYaml(save(edges));
    const reversed = configToYaml(save([...edges].reverse()));
    for (const text of [forward, reversed]) {
      expect(configToNodes(parseYaml(text), types).edges).toHaveLength(4);
    }
    expect(reversed).toBe(forward);
  });

  for (const [fault, reason] of [
    ['duplicate branch', /duplicate|conflict|already|multiple/i],
    ['duplicate input', /duplicate|conflict|already|multiple/i],
    ['dependency cycle', /cycl/i],
    ['unknown source', /unknown|missing|unresolved|not found/i],
    ['unknown target', /unknown|missing|unresolved|not found/i],
  ] as const) {
    it('refuses export for ' + fault, () => {
      const { edges, feedback, save } = diamond();
      expect(save(edges).modules).toHaveLength(4);
      const invalid = edges.map(edge => ({ ...edge }));
      switch (fault) {
        case 'duplicate branch': invalid[1].sourceHandle = invalid[0].sourceHandle; break;
        case 'duplicate input': invalid[3].targetHandle = invalid[2].targetHandle; break;
        case 'dependency cycle': invalid.push(feedback); break;
        case 'unknown source': invalid[2].source = 'missing-source'; break;
        case 'unknown target': invalid[0].target = 'missing-target'; break;
      }
      expect(() => save(invalid)).toThrow(reason);
    });
  }
});
