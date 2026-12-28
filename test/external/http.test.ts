import { describe, expect, test } from 'bun:test';
import { createPublicClient, type Hex, http, type PublicClient, parseAbi } from 'viem';
import { baseSepolia } from 'viem/chains';
import { ExternalClanker, type ExternalLaunchAdapter } from '../../src/external/index.js';
import {
  CALLER,
  createStubAdapter,
  makeRpcReceipt,
  makeRpcTx,
  makeSnapshot,
  rejectError,
  TARGET,
  type TestInput,
  TOKEN_A,
  TX_HASH,
} from './helpers.js';

const abi = parseAbi(['function decimals() view returns (uint8)']);
type NodeError = { code: number; message: string; data?: Hex };

/** Runs a client on a real HTTP node, so viem wraps the errors itself. */
async function withNode(
  {
    error,
    results,
    adapter,
  }: {
    /** The answer to each method without a result. */
    error: NodeError;
    results: (method: string, params: unknown[]) => unknown;
    adapter: ExternalLaunchAdapter<TestInput>;
  },
  run: (client: ExternalClanker<TestInput>) => Promise<void>
) {
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { id, method, params } = (await request.json()) as {
        id: number;
        method: string;
        params: unknown[];
      };
      const result = method === 'eth_chainId' ? '0x14a34' : results(method, params);
      return Response.json({ jsonrpc: '2.0', id, ...(result ? { result } : { error }) });
    },
  });
  const client = new ExternalClanker<TestInput>({
    chainId: 84532,
    publicClient: createPublicClient({
      chain: baseSepolia,
      transport: http(`${server.url}v2/SECRET_KEY`, { retryCount: 0 }),
    }),
    caller: CALLER,
    allowedTargets: [TARGET],
    adapter,
  });
  try {
    await run(client);
  } finally {
    await server.stop(true);
  }
}

describe('adapter reads on an HTTP node', () => {
  const nodeErrors: NodeError[] = [
    { code: -32000, message: 'header not found' },
    { code: -32001, message: 'block not found: 0x64' },
    { code: -32603, message: 'Internal error' },
    { code: 429, message: 'Too many requests' },
    { code: 15, message: 'Rate limit reached' },
  ];
  const reverts: NodeError[] = [
    { code: 3, message: 'execution reverted', data: '0x12345678' },
    { code: -32603, message: 'execution reverted', data: '0x12345678' },
    { code: -32603, message: 'VM Exception', data: '0x12345678' },
  ];
  const mined: Record<string, unknown> = {
    eth_getTransactionReceipt: makeRpcReceipt(),
    eth_getTransactionByHash: makeRpcTx(),
  };
  const results = (method: string) => mined[method];
  const read = (publicClient: PublicClient, blockNumber?: bigint) =>
    publicClient.readContract({ address: TARGET, abi, functionName: 'decimals', blockNumber });
  const { adapter } = createStubAdapter<TestInput>({
    async build(_input, { publicClient }) {
      await read(publicClient);
      throw new Error('The read did not fail.');
    },
    async parse({ blockNumber }, { publicClient }) {
      await read(publicClient, blockNumber);
      return [TOKEN_A];
    },
  });

  for (const error of nodeErrors)
    test(`asks to try again after node error ${error.code}`, () =>
      withNode({ error, results, adapter }, async (client) => {
        const prepared = await rejectError(client.getDeployTransaction({ id: 'http' }));
        expect(prepared.data).toMatchObject({ rawName: 'NetworkError', type: 'unknown' });
        const confirmed = await client.waitForTransaction(TX_HASH, makeSnapshot());
        expect(confirmed.error?.data.rawName).toBe('ReceiptUnavailable');
      }));

  for (const error of reverts)
    test(`treats "${error.message}" with code ${error.code} as final and hides the RPC URL`, () =>
      withNode({ error, results, adapter }, async (client) => {
        const prepared = await rejectError(client.getDeployTransaction({ id: 'http' }));
        expect(prepared.data.rawName).toBe('InvalidInput');
        expect(prepared.data.label).toContain('"decimals" reverted');
        expect(prepared.data.label).not.toContain('SECRET_KEY');
        expect(prepared.data.label).not.toContain('http');
        expect((prepared.cause as Error).name).toBe('ContractFunctionExecutionError');
        const confirmed = await client.waitForTransaction(TX_HASH, makeSnapshot());
        expect(confirmed.error?.data.rawName).toBe('LaunchUnconfirmed');
        expect((confirmed.error?.cause as Error).name).toBe('ContractFunctionExecutionError');
      }));
});

describe('simulation on an HTTP node', () => {
  const { adapter } = createStubAdapter<TestInput>();
  const results = (method: string, [address]: unknown[]) => {
    if (method === 'eth_getBalance') return '0x1';
    if (method === 'eth_getCode') return address === TOKEN_A ? '0x' : '0x6080';
  };
  const simulate = async (client: ExternalClanker<TestInput>, value: bigint) =>
    client.deploySimulate(await client.getDeployTransaction({ id: 'http', value }));

  // The answers of the public Base nodes.
  test('names a low balance', () =>
    withNode(
      { error: { code: -32003, message: 'EVM error: OutOfFunds' }, results, adapter },
      async (client) => {
        const { error } = await simulate(client, 2n);
        expect(error?.data).toMatchObject({ rawName: 'SimulationFailed', type: 'state' });
        expect(error?.data.label).toBe('The wallet does not have enough ETH to launch.');
      }
    ));

  for (const message of ['EVM error: InvalidFEOpcode', 'out of gas: gas required exceeds: 1'])
    test(`does not ask to try again after "${message}"`, () =>
      withNode({ error: { code: -32003, message }, results, adapter }, async (client) => {
        const { error } = await simulate(client, 1n);
        expect(error?.data).toMatchObject({ rawName: 'SimulationFailed', type: 'state' });
        expect(error?.data.label).toBe(
          'The launch call fails in simulation. Transaction creation failed.'
        );
      }));

  test('asks to try again when the node is behind', () =>
    withNode(
      { error: { code: -32000, message: 'header not found' }, results, adapter },
      async (client) => {
        const { error } = await simulate(client, 1n);
        expect(error?.data).toMatchObject({ rawName: 'NetworkError', type: 'unknown' });
      }
    ));
});
