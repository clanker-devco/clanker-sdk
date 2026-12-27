import { describe, expect, test } from 'bun:test';
import {
  type Client,
  createWalletClient,
  custom,
  fallback,
  type Hex,
  numberToHex,
  parseTransaction,
} from 'viem';
import {
  createNonceManager,
  generatePrivateKey,
  privateKeyToAccount,
  toAccount,
} from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { jsonRpc } from 'viem/nonce';
import { ExternalClanker } from '../../src/external/index.js';
import {
  CALLER,
  createPublicHarness,
  createStubAdapter,
  createWalletHarness,
  OTHER_CALLER,
  prepareAndDeploy,
  RAW_DATA,
  type RpcHandler,
  rejectError,
  rpcError,
  sendMethodCount,
  setupDefaultClient,
  TAGGED_DATA,
  TARGET,
  type TestInput,
  TX_HASH,
} from './helpers.js';

const clientFor = (wallet: Client) =>
  new ExternalClanker<TestInput>({
    chainId: 84532,
    publicClient: createPublicHarness().client,
    wallet,
    adapter: createStubAdapter<TestInput>().adapter,
    allowedTargets: [TARGET],
  });

describe('smart account', () => {
  const smartAccount = { address: CALLER, type: 'smart' } as never;

  /** A client with its own `sendTransaction`, as Privy and permissionless make it. */
  const setup = (send: () => Promise<Hex> = async () => TX_HASH) => {
    const bundler = createWalletHarness({ accounts: [] });
    const calls: Record<string, unknown>[] = [];
    const wallet = createWalletClient({
      account: smartAccount,
      chain: baseSepolia,
      transport: fallback([custom(bundler.stub.provider), custom(bundler.stub.provider)]),
    }).extend(() => ({
      sendTransaction: (call: Record<string, unknown>) => {
        calls.push(call);
        return send();
      },
    }));
    return { client: clientFor(wallet), bundler, calls };
  };

  test('sends once through the client and not through the wallet methods', async () => {
    const { client, bundler, calls } = setup();
    const launch = await client.getDeployTransaction({ id: 'smart', value: 5n });
    expect(launch.caller).toBe(CALLER);
    const sent = await client.deploy(launch);
    expect(sent.txHash).toBe(TX_HASH);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      account: smartAccount,
      chain: { id: 84532 },
      to: TARGET,
      data: TAGGED_DATA,
      value: 5n,
    });
    expect(bundler.stub.count('eth_accounts')).toBe(0);
    expect(sendMethodCount(bundler)).toBe(0);
  });

  test('reports a rejection, and each other failure as uncertain', async () => {
    const failures = [
      [() => Promise.reject(rpcError(4001, 'User rejected')), 'UserRejected'],
      [() => Promise.reject(rpcError(-32500, 'The sponsor refused')), 'SendUncertain'],
      [() => Promise.reject(new Error('Timed out')), 'SendUncertain'],
      [() => Promise.resolve(undefined as never), 'SendUncertain'],
    ] as const;
    for (const [send, rawName] of failures) {
      const { client, calls } = setup(send);
      const { error } = await prepareAndDeploy(client, { id: rawName });
      expect(error?.data.rawName).toBe(rawName);
      expect(calls).toHaveLength(1);
    }
  });

  test('reads the chain from the client, because Privy can change it', async () => {
    const { stub } = createWalletHarness();
    let chainId = 84532;
    let sends = 0;
    const wallet = createWalletClient({
      account: smartAccount,
      chain: baseSepolia,
      transport: custom(stub.provider),
    }).extend(() => ({
      getChainId: async () => chainId,
      sendTransaction: async () => {
        sends += 1;
        return TX_HASH;
      },
    }));
    const client = clientFor(wallet);
    const launch = await client.getDeployTransaction({ id: 'switched' });
    chainId = 8453;
    expect((await client.deploy(launch)).error?.data.rawName).toBe('ChainMismatch');
    expect(sends).toBe(0);
  });

  test('sends through the client when a smart account has the type of a private key', async () => {
    const { stub, state } = createWalletHarness();
    const account = toAccount({
      address: CALLER,
      signMessage: async () => '0x',
      signTypedData: async () => '0x',
      signTransaction: async () => {
        throw new Error('A smart account does not sign transactions');
      },
    });
    const calls: Record<string, unknown>[] = [];
    const wallet = createWalletClient({
      account,
      chain: baseSepolia,
      transport: custom(stub.provider),
    }).extend(() => ({
      sendTransaction: async (call: Record<string, unknown>) => {
        calls.push(call);
        return TX_HASH;
      },
    }));
    expect((await prepareAndDeploy(clientFor(wallet), { id: 'local' })).txHash).toBe(TX_HASH);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ to: TARGET, data: TAGGED_DATA, value: 0n });
    expect(sendMethodCount({ client: wallet, stub, state })).toBe(0);
  });

  test('sends nothing when the client has no sendTransaction for a smart account', async () => {
    const { stub, state } = createWalletHarness();
    const wallet = createWalletClient({
      account: smartAccount,
      chain: baseSepolia,
      transport: custom(stub.provider),
    });
    const { error } = await prepareAndDeploy(clientFor(wallet), { id: 'plain' });
    expect(error?.data.rawName).toBe('AccountMismatch');
    expect(sendMethodCount({ client: wallet, stub, state })).toBe(0);
  });
});

describe('connected accounts', () => {
  test('sends from the account of the client when it is not the first one', async () => {
    const { client, wal } = setupDefaultClient({ walletAccounts: [OTHER_CALLER, CALLER] });
    const sent = await prepareAndDeploy(client, { id: 'second' });
    expect(sent.request?.caller).toBe(CALLER);
    const request = wal.stub.requests.find(({ method }) => method === 'eth_sendTransaction');
    expect(request?.params).toMatchObject([{ from: CALLER }]);
  });

  test('uses the first account when the client has none', async () => {
    const { client } = setupDefaultClient({
      walletAccount: null,
      walletAccounts: [OTHER_CALLER, CALLER],
    });
    expect((await client.getDeployTransaction({ id: 'first' })).caller).toBe(OTHER_CALLER);
  });

  test('rejects an account that is not connected', async () => {
    const { client } = setupDefaultClient({ walletAccounts: [OTHER_CALLER] });
    const error = await rejectError(client.getDeployTransaction({ id: 'missing' }));
    expect(error.data.rawName).toBe('AccountMismatch');
  });
});

describe('nonce manager', () => {
  /** The node counts each accepted transaction. `fail` can stop one step. */
  const setup = () => {
    const nonces: (number | undefined)[] = [];
    const gas: (bigint | undefined)[] = [];
    const node: { fail?: RpcHandler } = {};
    const account = privateKeyToAccount(generatePrivateKey(), {
      nonceManager: createNonceManager({ source: jsonRpc() }),
    });
    const { client } = setupDefaultClient({
      walletAccount: account,
      walletOverride: async (request) => {
        const failed = await node.fail?.(request);
        if (failed !== undefined) return failed;
        if (request.method === 'eth_getTransactionCount') return numberToHex(7 + nonces.length);
        if (request.method !== 'eth_sendRawTransaction') return;
        const signed = parseTransaction((request.params as [Hex])[0]);
        nonces.push(signed.nonce);
        gas.push(signed.gas);
        return TX_HASH;
      },
    });
    const launch = (id: number) =>
      prepareAndDeploy(client, { id: `${id}`, data: `${RAW_DATA}0${id}` as Hex });
    return { launch, node, nonces, gas };
  };

  test('gives each launch its own nonce when two run at the same time', async () => {
    const { launch, nonces, gas } = setup();
    const sent = await Promise.all([launch(1), launch(2)]);
    expect(sent.map(({ error }) => error)).toEqual([undefined, undefined]);
    expect(nonces.sort()).toEqual([7, 8]);
    expect(gas).toEqual([300_000n, 300_000n]);
  });

  test('does not use a nonce again after an uncertain send', async () => {
    const { launch, node, nonces } = setup();
    await launch(1);
    node.fail = ({ method }) => {
      if (method === 'eth_sendRawTransaction') throw rpcError(-32603, 'The node failed');
    };
    expect((await launch(2)).error?.data.rawName).toBe('SendUncertain');
    node.fail = undefined;
    expect((await launch(3)).error).toBeUndefined();
    expect(nonces[1]).toBeGreaterThan(7);
  });

  test('takes no nonce when a step before the send fails', async () => {
    let isEstimated = false;
    const steps: [RpcHandler, string][] = [
      [
        ({ method }) => {
          if (method === 'eth_estimateGas') throw rpcError(3, 'execution reverted');
        },
        'SimulationFailed',
      ],
      [
        ({ method }) => {
          if (method === 'eth_estimateGas') isEstimated = true;
          if (method === 'eth_chainId' && isEstimated) return numberToHex(1);
        },
        'ChainMismatch',
      ],
    ];
    for (const [fail, rawName] of steps) {
      const { launch, node, nonces } = setup();
      await launch(1);
      node.fail = fail;
      expect((await launch(2)).error?.data.rawName).toBe(rawName as never);
      node.fail = undefined;
      await launch(3);
      expect(nonces).toEqual([7, 8]);
    }
  });
});
