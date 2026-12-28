import { describe, expect, test } from 'bun:test';
import {
  type Address,
  BaseError,
  ChainMismatchError,
  ChainNotFoundError,
  createWalletClient,
  custom,
  fallback,
  getAddress,
  type Hex,
  numberToHex,
  parseTransaction,
  TimeoutError,
} from 'viem';
import { sendTransaction } from 'viem/actions';
import { base, baseSepolia, mainnet } from 'viem/chains';
import { ExternalClanker, type PreparedLaunch } from '../../src/external/index.js';
import {
  CALLER,
  createDeferred,
  createPublicHarness,
  createStubAdapter,
  createWalletHarness,
  makeLocalAccount,
  makeSnapshot,
  OTHER_CALLER,
  prepareAndDeploy,
  RAW_DATA,
  REPLACEMENT_HASH,
  rejectError,
  rpcError,
  sendMethodCount,
  setupDefaultClient,
  TAGGED_DATA,
  TARGET,
  type TestInput,
  TOKEN_A,
  TX_HASH,
} from './helpers.js';

const value = 123_456_789n;
const build = async () => ({ to: TARGET, data: RAW_DATA, value, expectedTokens: [TOKEN_A] });

describe('preparation', () => {
  test('rejects a form and a used, copied, edited, restored or foreign preparation', async () => {
    const { client, wal, adp } = setupDefaultClient();
    const other = setupDefaultClient();

    const prepared = await client.getDeployTransaction({ id: 'launch' });
    const foreign = await other.client.getDeployTransaction({ id: 'foreign' });
    const copy = { ...prepared } as unknown as PreparedLaunch;
    const edited = { ...prepared, value: 1n } as unknown as PreparedLaunch;
    const restored = makeSnapshot() as unknown as PreparedLaunch;

    // @ts-expect-error A form is not a prepared launch.
    const form: PreparedLaunch = { id: 'launch' };

    adp.resetCounts();
    wal.stub.clear();

    for (const candidate of [form, copy, edited, restored, foreign]) {
      const res = await client.deploy(candidate);
      expect(res.error?.data.rawName).toBe('InvalidPreparation');
      expect(res.error?.data.type).toBe('state');
    }
    expect(adp.buildCount).toBe(0);
    expect(sendMethodCount(wal)).toBe(0);

    const first = await client.deploy(prepared);
    expect(first.error).toBeUndefined();
    expect(sendMethodCount(wal)).toBe(1);

    adp.resetCounts();
    const second = await client.deploy(prepared);
    expect(second.error?.data.rawName).toBe('InvalidPreparation');
    expect(second.error?.data.type).toBe('state');
    expect(adp.buildCount).toBe(0);
    expect(sendMethodCount(wal)).toBe(1);
  });

  test('uses the preparation when the last simulation fails', async () => {
    let failCall = false;
    const { client, wal } = setupDefaultClient({
      publicOverride: (req) => {
        if (req.method === 'eth_call' && failCall) {
          throw rpcError(3, 'execution reverted: DeadlineExpired');
        }
      },
    });
    const prepared = await client.getDeployTransaction({ id: 'launch' });
    failCall = true;

    const first = await client.deploy(prepared);
    expect(first.error?.data.rawName).toBe('SimulationFailed');
    expect(first.error?.data.type).toBe('state');
    expect(sendMethodCount(wal)).toBe(0);

    failCall = false;
    const reuse = await client.deploy(prepared);
    expect(reuse.error?.data.rawName).toBe('InvalidPreparation');
    expect(reuse.error?.data.type).toBe('state');
    expect(sendMethodCount(wal)).toBe(0);
  });

  test('rejects a copy with a missing field or a prototype', async () => {
    const { client, wal, adp } = setupDefaultClient();
    const prepared = await client.getDeployTransaction({ id: 'launch' });

    // A site can copy a launch with a spread, so all 7 fields are own enumerable properties.
    const spread = { ...prepared };
    expect(Object.keys(spread).sort()).toEqual([
      'caller',
      'chainId',
      'data',
      'expectedTokens',
      'rawData',
      'to',
      'value',
    ]);

    const withoutRawData = { ...prepared } as Record<string, unknown>;
    delete withoutRawData.rawData;
    const withoutTokens = { ...prepared } as Record<string, unknown>;
    delete withoutTokens.expectedTokens;
    const protoCopy = Object.create(prepared) as Record<string, unknown>;

    adp.resetCounts();
    wal.stub.clear();

    for (const candidate of [withoutRawData, withoutTokens, protoCopy]) {
      const deployRes = await client.deploy(candidate as unknown as PreparedLaunch);
      expect(deployRes.error?.data.rawName).toBe('InvalidPreparation');

      const simRes = await client.deploySimulate(candidate as unknown as PreparedLaunch);
      expect(simRes.error?.data.rawName).toBe('InvalidPreparation');
    }

    expect(adp.buildCount).toBe(0);
    expect(sendMethodCount(wal)).toBe(0);
  });

  test('builds once and simulates the exact tagged call', async () => {
    const { client, pub, wal, adp } = setupDefaultClient();
    const prepared = await client.getDeployTransaction({ id: 'launch', value: 5n });
    const sim = await client.deploySimulate(prepared);
    if (sim.error) throw sim.error;
    expect(sim.gas).toBe(250_000n);
    for (const method of ['eth_call', 'eth_estimateGas']) {
      const req = pub.stub.requests.find((r) => r.method === method);
      const tx = (req?.params as Record<string, string>[])[0];
      expect(tx.from.toLowerCase()).toBe(CALLER.toLowerCase());
      expect(tx.to.toLowerCase()).toBe(TARGET.toLowerCase());
      expect(tx.data).toBe(TAGGED_DATA);
      expect(tx.value).toBe('0x5');
    }
    const res = await client.deploy(sim.request);
    expect(res.error).toBeUndefined();
    expect(adp.buildCount).toBe(1);
    expect(wal.stub.count('eth_sendTransaction')).toBe(1);
  });

  test('does not send a second launch after an uncertain send of the first one', async () => {
    const { client, pub, wal } = setupDefaultClient({
      walletOverride: (req) => {
        if (req.method === 'eth_sendTransaction') throw new Error('The connection closed.');
      },
    });
    const prepared = await client.getDeployTransaction({ id: 'first' });
    const first = await client.deploy(prepared);
    expect(first.error?.data.rawName).toBe('SendUncertain');
    pub.state.launchedTokens.add(TOKEN_A);

    const samePreparation = await client.deploy(prepared);
    expect(samePreparation.error?.data.rawName).toBe('InvalidPreparation');
    const sameInput = await prepareAndDeploy(client, { id: 'first' });
    expect(sameInput.error?.data.rawName).toBe('AlreadyLaunched');
    for (const { error } of [first, samePreparation, sameInput])
      expect(error?.data.label).toContain('Check wallet activity before you launch again.');
    expect(sendMethodCount(wal)).toBe(1);
  });
});

describe('before the wallet request', () => {
  test('returns WalletRequired without a wallet', async () => {
    const { client, adp } = setupDefaultClient({ callerMode: true });
    const prepared = await client.getDeployTransaction({ id: 'launch' });
    adp.resetCounts();

    const resPrepared = await client.deploy(prepared);
    expect(resPrepared.error?.data.rawName).toBe('WalletRequired');
    expect(resPrepared.error?.data.type).toBe('state');
    expect(adp.buildCount).toBe(0);
  });

  test('returns AccountMismatch when the account changes after the preparation', async () => {
    const { client, wal } = setupDefaultClient({ walletAccount: null });
    const prepared = await client.getDeployTransaction({ id: 'launch' });
    wal.state.accounts = [OTHER_CALLER];

    const res = await client.deploy(prepared);
    expect(res.error?.data.rawName).toBe('AccountMismatch');
    expect(res.error?.data.type).toBe('state');
    expect(sendMethodCount(wal)).toBe(0);
  });

  test('returns ChainMismatch when the wallet chain changes after the preparation', async () => {
    const { client, wal } = setupDefaultClient({ walletChain: null });
    const prepared = await client.getDeployTransaction({ id: 'launch' });
    wal.state.chainId = 8453;

    const res = await client.deploy(prepared);
    expect(res.error?.data.rawName).toBe('ChainMismatch');
    expect(res.error?.data.type).toBe('state');
    expect(sendMethodCount(wal)).toBe(0);
  });

  test('returns ChainMismatch when the public chain has the predicted token', async () => {
    const { client, pub, wal } = setupDefaultClient({ publicChain: null });
    const prepared = await client.getDeployTransaction({ id: 'launch' });
    pub.state.chainId = 8453;
    pub.state.launchedTokens.add(TOKEN_A);

    const res = await client.deploy(prepared);
    expect(res.error?.data.rawName).toBe('ChainMismatch');
    expect(sendMethodCount(wal)).toBe(0);
  });

  test('returns ChainMismatch and WalletRequired only before the wallet request', async () => {
    // The checks just before the send see a wallet change during the simulation: no send request.
    for (const change of ['chain', 'account'] as const) {
      const { client, wal } = setupDefaultClient({
        publicOverride: (req) => {
          if (req.method !== 'eth_estimateGas') return;
          if (change === 'chain') wal.state.chainId = 8453;
          else wal.state.accounts = [];
        },
        walletChain: null,
        walletAccount: null,
      });
      const prepared = await client.getDeployTransaction({ id: `${change}` });
      const res = await client.deploy(prepared);
      expect(res.error?.data.rawName).toBe(
        change === 'chain' ? 'ChainMismatch' : 'AccountMismatch'
      );
      expect(res.error?.data.type).toBe('state');
      expect(sendMethodCount(wal)).toBe(0);
    }

    // The same viem error names from inside the wallet request prove nothing: SendUncertain.
    const afterRequest: Error[] = [
      new ChainMismatchError({ chain: baseSepolia, currentChainId: 1 }),
      new ChainNotFoundError(),
      new BaseError('No account configured.', { name: 'AccountNotFoundError' }),
      new BaseError('Unsupported account type.', { name: 'AccountTypeNotSupportedError' }),
    ];
    for (const thrown of afterRequest) {
      const { client, wal } = setupDefaultClient({
        walletOverride: (req) => {
          if (req.method === 'eth_sendTransaction') throw thrown;
        },
      });
      const prepared = await client.getDeployTransaction({ id: 'after' });
      const res = await client.deploy(prepared);
      expect(res.error?.data.rawName).toBe('SendUncertain');
      expect(res.error?.data.type).toBe('unknown');
      expect(wal.stub.count('eth_sendTransaction')).toBe(1);
      expect(wal.stub.count('wallet_sendTransaction')).toBe(0);
    }

    // A JSON-RPC wallet on a fallback transport can send twice: refused before a send request.
    const first = createWalletHarness();
    const second = createWalletHarness();
    for (const account of [CALLER, undefined]) {
      const fallbackClient = new ExternalClanker<TestInput>({
        chainId: 84532,
        publicClient: createPublicHarness().client,
        wallet: createWalletClient({
          account,
          chain: baseSepolia,
          transport: fallback([custom(first.stub.provider), custom(second.stub.provider)]),
        }),
        adapter: createStubAdapter().adapter,
        allowedTargets: [TARGET],
      });
      const fallbackDeploy = await prepareAndDeploy(fallbackClient, { id: 'fallback' });
      expect(fallbackDeploy.error?.data.rawName).toBe('WalletRequired');
    }
    expect(sendMethodCount(first) + sendMethodCount(second)).toBe(0);
  });

  test('checks the chain and the account of each wallet type', async () => {
    const chainCases: Array<{
      name: string;
      walletChain: typeof base | typeof baseSepolia | typeof mainnet | null;
      liveChainId: number;
      targetChainId: 8453 | 84532;
      shouldPass: boolean;
    }> = [
      {
        name: 'no chain on Sepolia',
        walletChain: null,
        liveChainId: 84532,
        targetChainId: 84532,
        shouldPass: true,
      },
      {
        name: 'no chain wrong live',
        walletChain: null,
        liveChainId: 1,
        targetChainId: 84532,
        shouldPass: false,
      },
      {
        name: 'Base Sepolia match',
        walletChain: baseSepolia,
        liveChainId: 84532,
        targetChainId: 84532,
        shouldPass: true,
      },
      {
        name: 'Base on Sepolia',
        walletChain: base,
        liveChainId: 84532,
        targetChainId: 84532,
        shouldPass: false,
      },
      {
        name: 'Base match',
        walletChain: base,
        liveChainId: 8453,
        targetChainId: 8453,
        shouldPass: true,
      },
      {
        name: 'Base Sepolia on Base',
        walletChain: baseSepolia,
        liveChainId: 8453,
        targetChainId: 8453,
        shouldPass: false,
      },
      {
        name: 'other chain mainnet',
        walletChain: mainnet,
        liveChainId: 1,
        targetChainId: 84532,
        shouldPass: false,
      },
    ];

    const accountModes = ['json-rpc', 'local', 'none'] as const;

    for (const chainCase of chainCases) {
      for (const mode of accountModes) {
        const local = makeLocalAccount();
        const walletAccount = mode === 'json-rpc' ? CALLER : mode === 'local' ? local : null;
        const expectedCaller = mode === 'local' ? local.address : CALLER;
        const { client, wal } = setupDefaultClient({
          chainId: chainCase.targetChainId,
          walletChain: chainCase.walletChain,
          walletAccount,
          walletAccounts: [expectedCaller],
        });
        wal.state.chainId = chainCase.liveChainId;

        if (chainCase.shouldPass) {
          const prepared = await client.getDeployTransaction({ id: `${chainCase.name}-${mode}` });
          expect(prepared.caller).toBe(expectedCaller);
          const sim = await client.deploySimulate(prepared);
          expect(sim.error).toBeUndefined();
          const sent = await client.deploy(prepared);
          expect(sent.error).toBeUndefined();
        } else {
          const err = await rejectError(
            client.getDeployTransaction({ id: `${chainCase.name}-${mode}` })
          );
          expect(err.data.rawName).toBe('ChainMismatch');
          expect(err.data.type).toBe('state');
          expect(sendMethodCount(wal)).toBe(0);
        }
      }
    }
  });

  test('checks the wallet again after the simulation and reads the call once', async () => {
    // A prepared launch is checked before the wallet in caller mode.
    const callerMode = setupDefaultClient({ callerMode: true });
    const badInCaller = await callerMode.client.deploy(makeSnapshot() as unknown as PreparedLaunch);
    expect(badInCaller.error?.data.rawName).toBe('InvalidPreparation');

    // Account switch during simulation stops deploy right before wallet send.
    let switchDuringSim = false;
    const accSwitch = setupDefaultClient({
      walletAccount: null,
      publicOverride: (req) => {
        if (switchDuringSim && req.method === 'eth_call') {
          accSwitch.wal.state.accounts = [OTHER_CALLER];
        }
      },
    });
    const pAcc = await accSwitch.client.getDeployTransaction({ id: 'acc' });
    switchDuringSim = true;
    const accRes = await accSwitch.client.deploy(pAcc);
    expect(accRes.error?.data.rawName).toBe('AccountMismatch');
    expect(sendMethodCount(accSwitch.wal)).toBe(0);

    // Chain switch during simulation stops deploy right before wallet send.
    let switchChainDuringSim = false;
    const chainSwitch = setupDefaultClient({
      walletChain: null,
      publicOverride: (req) => {
        if (switchChainDuringSim && req.method === 'eth_estimateGas') {
          chainSwitch.wal.state.chainId = 8453;
        }
      },
    });
    const pChain = await chainSwitch.client.getDeployTransaction({ id: 'chain' });
    switchChainDuringSim = true;
    const chainRes = await chainSwitch.client.deploy(pChain);
    expect(chainRes.error?.data.rawName).toBe('ChainMismatch');
    expect(sendMethodCount(chainSwitch.wal)).toBe(0);

    // Adapter result getters are read once only.
    const reads = { to: 0, data: 0, value: 0, expectedTokens: 0 };
    const getterClient = setupDefaultClient({
      build: async () => ({
        get to() {
          reads.to += 1;
          return TARGET;
        },
        get data() {
          reads.data += 1;
          return RAW_DATA;
        },
        get value() {
          reads.value += 1;
          return 0n;
        },
        get expectedTokens() {
          reads.expectedTokens += 1;
          return [TOKEN_A];
        },
      }),
    });
    const prepared = await getterClient.client.getDeployTransaction({ id: 'getters' });
    expect(reads).toEqual({ to: 1, data: 1, value: 1, expectedTokens: 1 });

    // deploySimulate(prepared) returns the identical object and checks the preparation, chain and account.
    const sim = await getterClient.client.deploySimulate(prepared);
    expect(sim.error).toBeUndefined();
    if (!sim.error) {
      expect(sim.request).toBe(prepared);
      expect(Object.isFrozen(sim)).toBe(true);
    }
    const simCopy = await getterClient.client.deploySimulate({
      ...prepared,
    } as unknown as PreparedLaunch);
    expect(simCopy.error?.data.rawName).toBe('InvalidPreparation');
  });

  test('stops before the second wallet step when the wallet changes', async () => {
    for (const mode of ['fallback-account', 'fallback-chain', 'local-chain'] as const) {
      const local = makeLocalAccount();
      let signatures = 0;
      const counted = {
        ...local,
        signTransaction: (async (...args: Parameters<typeof local.signTransaction>) => {
          signatures++;
          return local.signTransaction(...args);
        }) as typeof local.signTransaction,
      };
      let changed = false;
      const { client, wal } = setupDefaultClient({
        walletAccount: mode === 'local-chain' ? counted : CALLER,
        walletAccounts: mode === 'local-chain' ? [local.address] : undefined,
        walletOverride: (req) => {
          if (mode === 'local-chain' && req.method === 'eth_getTransactionCount') {
            changed = true;
            wal.state.chainId = 8453;
          }
          if (mode !== 'local-chain' && req.method === 'eth_sendTransaction') {
            changed = true;
            if (mode === 'fallback-account') wal.state.accounts = [OTHER_CALLER];
            else wal.state.chainId = 8453;
            throw rpcError(-32601, 'unsupported');
          }
        },
      });
      const res = await prepareAndDeploy(client, { id: `change-${mode}` });
      expect(changed).toBe(true);
      expect(res.error?.data.rawName).toBe(
        mode === 'fallback-account' ? 'AccountMismatch' : 'ChainMismatch'
      );
      expect(signatures).toBe(0);
      expect(wal.stub.count('wallet_sendTransaction')).toBe(0);
      expect(wal.stub.count('eth_sendRawTransaction')).toBe(0);
    }
  });
});

describe('wallet request', () => {
  test('returns UserRejected when the user rejects the request', async () => {
    const { client, wal } = setupDefaultClient({
      walletOverride: (req) => {
        if (req.method === 'eth_sendTransaction') {
          throw rpcError(4001, 'User rejected the request.');
        }
      },
    });
    const prepared = await client.getDeployTransaction({ id: 'launch' });
    const res = await client.deploy(prepared);
    expect(res.error?.data.rawName).toBe('UserRejected');
    expect(res.error?.data.type).toBe('caller');
    expect(wal.stub.count('eth_sendTransaction')).toBe(1);
    expect(wal.stub.count('wallet_sendTransaction')).toBe(0);
  });

  test('returns SendUncertain when the wallet throws or returns an invalid hash', async () => {
    const errors: unknown[] = [
      new TimeoutError({ body: {}, url: 'http://wallet' }),
      rpcError(4900, 'Provider disconnected'),
      rpcError(-32603, 'Internal RPC error'),
    ];
    for (const thrown of errors) {
      const { client, wal } = setupDefaultClient({
        walletOverride: (req) => {
          if (req.method === 'eth_sendTransaction') throw thrown;
        },
      });
      const prepared = await client.getDeployTransaction({ id: 'launch' });
      const res = await client.deploy(prepared);
      expect(res.error?.data.rawName).toBe('SendUncertain');
      expect(res.error?.data.type).toBe('unknown');
      expect(wal.stub.count('eth_sendTransaction')).toBe(1);
      expect(wal.stub.count('wallet_sendTransaction')).toBe(0);
    }

    const badHash = setupDefaultClient({
      walletOverride: (req) => {
        if (req.method === 'eth_sendTransaction') return '0x1234';
      },
    });
    const prepared = await badHash.client.getDeployTransaction({ id: 'bad-hash' });
    const res = await badHash.client.deploy(prepared);
    expect(res.error?.data.rawName).toBe('SendUncertain');
    expect(res.error?.data.type).toBe('unknown');
  });

  test('does not try the second method after an unexpected RPC error', async () => {
    for (const code of [-32000, -32602, -32003, 4200]) {
      const { client, wal } = setupDefaultClient({
        walletOverride: (req) => {
          if (req.method === 'eth_sendTransaction') {
            throw rpcError(code, `RPC failure ${code}`);
          }
        },
      });
      const prepared = await client.getDeployTransaction({ id: `${code}` });
      const res = await client.deploy(prepared);
      expect(res.error?.data.rawName).toBe('SendUncertain');
      expect(res.error?.data.type).toBe('unknown');
      expect(wal.stub.count('eth_sendTransaction')).toBe(1);
      expect(wal.stub.count('wallet_sendTransaction')).toBe(0);
    }
  });

  test('returns a frozen submission for a valid hash', async () => {
    const { client, wal } = setupDefaultClient();
    const prepared = await client.getDeployTransaction({ id: 'launch' });
    const res = await client.deploy(prepared);
    expect(res.error).toBeUndefined();
    if (!res.error) {
      expect(res.txHash).toBe(TX_HASH);
      expect(res.request).toBe(prepared);
      expect(res.expectedTokens).toBe(prepared.expectedTokens);
      expect(Object.isFrozen(res)).toBe(true);
      expect(Object.isFrozen(res.request)).toBe(true);
      expect(Object.isFrozen(res.expectedTokens)).toBe(true);
    }
    expect(wal.stub.count('eth_sendTransaction')).toBe(1);
  });

  test('makes the exact number of requests for each account type', async () => {
    // Normal send.
    {
      const { client, wal } = setupDefaultClient();
      const prepared = await client.getDeployTransaction({ id: 'normal' });
      const res = await client.deploy(prepared);
      expect(res.error).toBeUndefined();
      expect(wal.stub.count('eth_sendTransaction')).toBe(1);
      expect(wal.stub.count('wallet_sendTransaction')).toBe(0);
    }

    // User rejection 4001.
    {
      const { client, wal } = setupDefaultClient({
        walletOverride: (req) => {
          if (req.method === 'eth_sendTransaction') throw rpcError(4001, 'Rejected');
        },
      });
      const prepared = await client.getDeployTransaction({ id: '4001' });
      const res = await client.deploy(prepared);
      expect(res.error?.data.rawName).toBe('UserRejected');
      expect(res.error?.data.type).toBe('caller');
      expect(wal.stub.count('eth_sendTransaction')).toBe(1);
      expect(wal.stub.count('wallet_sendTransaction')).toBe(0);
    }

    // -32601 then wallet_sendTransaction success, and -32004 then success.
    for (const code of [-32601, -32004]) {
      const { client, wal } = setupDefaultClient({
        walletOverride: (req) => {
          if (req.method === 'eth_sendTransaction') throw rpcError(code, 'Unsupported');
          if (req.method === 'wallet_sendTransaction') return TX_HASH;
        },
      });
      const prepared = await client.getDeployTransaction({ id: `${code}` });
      const res = await client.deploy(prepared);
      expect(res.error).toBeUndefined();
      expect(wal.stub.count('eth_sendTransaction')).toBe(1);
      expect(wal.stub.count('wallet_sendTransaction')).toBe(1);
    }

    // -32000 with empty wallet_sendTransaction state.
    {
      const { client, wal } = setupDefaultClient({
        walletOverride: (req) => {
          if (req.method === 'eth_sendTransaction') throw rpcError(-32000, 'already known');
        },
      });
      const prepared = await client.getDeployTransaction({ id: '32000-empty' });
      const res = await client.deploy(prepared);
      expect(res.error?.data.rawName).toBe('SendUncertain');
      expect(wal.stub.count('eth_sendTransaction')).toBe(1);
      expect(wal.stub.count('wallet_sendTransaction')).toBe(0);
    }

    // -32000 with primed wallet_sendTransaction state (both viem cache and prior SDK fallback).
    {
      let phase: 'prime' | 'eth32000' | 'fallback32000' = 'prime';
      const { client, wal } = setupDefaultClient({
        walletOverride: (req) => {
          if (phase === 'prime') {
            if (req.method === 'eth_sendTransaction') throw rpcError(-32601, 'Not found');
            if (req.method === 'wallet_sendTransaction') return TX_HASH;
          } else if (phase === 'eth32000') {
            if (req.method === 'eth_sendTransaction') throw rpcError(-32000, 'already known');
            if (req.method === 'wallet_sendTransaction') return TX_HASH;
          } else {
            if (req.method === 'eth_sendTransaction') throw rpcError(-32601, 'Not found');
            if (req.method === 'wallet_sendTransaction') throw rpcError(-32000, 'already known');
          }
        },
      });
      // Prime viem's internal wallet_sendTransaction cache on this exact wallet client.
      await sendTransaction(wal.client, {
        account: CALLER,
        chain: baseSepolia,
        to: TARGET,
        data: RAW_DATA,
        value: 0n,
      });
      // Also run one fallback launch through ExternalClanker.
      const p1 = await client.getDeployTransaction({ id: 'prime-sdk' });
      const r1 = await client.deploy(p1);
      expect(r1.error).toBeUndefined();

      wal.stub.clear();
      phase = 'eth32000';
      const p2 = await client.getDeployTransaction({ id: 'primed-eth-32000' });
      const r2 = await client.deploy(p2);
      expect(r2.error?.data.rawName).toBe('SendUncertain');
      expect(wal.stub.count('eth_sendTransaction')).toBe(1);
      expect(wal.stub.count('wallet_sendTransaction')).toBe(0);

      wal.stub.clear();
      phase = 'fallback32000';
      const p3 = await client.getDeployTransaction({ id: 'primed-wallet-32000' });
      const r3 = await client.deploy(p3);
      expect(r3.error?.data.rawName).toBe('SendUncertain');
      expect(wal.stub.count('eth_sendTransaction')).toBe(1);
      expect(wal.stub.count('wallet_sendTransaction')).toBe(1);
    }

    // Disconnect and timeout.
    for (const thrown of [
      rpcError(4900, 'Disconnected'),
      new TimeoutError({ body: {}, url: 'http://wallet' }),
    ]) {
      const { client, wal } = setupDefaultClient({
        walletOverride: (req) => {
          if (req.method === 'eth_sendTransaction') throw thrown;
        },
      });
      const prepared = await client.getDeployTransaction({ id: 'net' });
      const res = await client.deploy(prepared);
      expect(res.error?.data.rawName).toBe('SendUncertain');
      expect(wal.stub.count('eth_sendTransaction')).toBe(1);
      expect(wal.stub.count('wallet_sendTransaction')).toBe(0);
    }

    // Local account sends once through eth_sendRawTransaction and ignores client dataSuffix.
    {
      const local = makeLocalAccount();
      const { client, wal } = setupDefaultClient({
        walletAccount: local,
        walletAccounts: [local.address],
        walletDataSuffix: '0xdeadbeef',
      });
      const prepared = await client.getDeployTransaction({ id: 'local' });
      const res = await client.deploy(prepared);
      expect(res.error).toBeUndefined();
      expect(wal.stub.count('eth_sendRawTransaction')).toBe(1);
      expect(wal.stub.count('eth_sendTransaction')).toBe(0);
      expect(wal.stub.count('wallet_sendTransaction')).toBe(0);
      const rawReq = wal.stub.requests.find((r) => r.method === 'eth_sendRawTransaction');
      const signed = String((rawReq?.params as unknown[])[0]).toLowerCase();
      expect(signed).toContain(TAGGED_DATA.slice(2).toLowerCase());
      expect(signed).not.toContain('deadbeef');
    }
  });

  test('returns SendUncertain for provider code 5000', async () => {
    const { client, wal } = setupDefaultClient({
      walletOverride: (req) => {
        if (req.method === 'eth_sendTransaction') throw rpcError(5000, 'User rejected.');
      },
    });
    const prepared = await client.getDeployTransaction({ id: 'code-5000' });
    const res = await client.deploy(prepared);
    expect(res.error?.data.rawName).toBe('SendUncertain');
    expect(wal.stub.count('eth_sendTransaction')).toBe(1);
    expect(wal.stub.count('wallet_sendTransaction')).toBe(0);
  });

  test('sends the reviewed sender, target, value, data and chain with each method', async () => {
    const { client, wal } = setupDefaultClient({
      build,
      walletOverride: (req) => {
        if (req.method === 'eth_sendTransaction') throw rpcError(-32601, 'unsupported');
      },
    });
    const sent = await prepareAndDeploy(client, { id: 'exact' });
    expect(sent.error).toBeUndefined();
    const params = [
      {
        from: CALLER,
        to: TARGET,
        data: TAGGED_DATA,
        value: numberToHex(value),
        chainId: numberToHex(84532),
      },
    ];
    expect(wal.stub.requests.filter(({ method }) => method.endsWith('sendTransaction'))).toEqual([
      { method: 'eth_sendTransaction', params },
      { method: 'wallet_sendTransaction', params },
    ]);
  });

  test('tells the user to check the wallet after a rejection', async () => {
    const { client } = setupDefaultClient({
      walletOverride: (req) => {
        if (req.method === 'eth_sendTransaction') throw rpcError(4001, 'User denied request');
      },
    });
    const { error } = await prepareAndDeploy(client, { id: 'rejected' });
    expect(error?.data.rawName).toBe('UserRejected');
    expect(error?.data.label).toContain('Check wallet activity before you launch again.');
  });

  test('does not report an unexpected error as a safe failure', async () => {
    const { client: working } = createWalletHarness();
    let broken = false;
    const wallet = Object.defineProperty({ ...working }, 'account', {
      get() {
        if (broken) throw new Error('The wallet is broken.');
        return working.account;
      },
    });
    const client = new ExternalClanker<TestInput>({
      chainId: 84532,
      publicClient: createPublicHarness().client,
      wallet,
      adapter: createStubAdapter<TestInput>().adapter,
      allowedTargets: [TARGET],
    });
    const prepared = await client.getDeployTransaction({ id: 'broken' });
    broken = true;
    const simulated = await client.deploySimulate(prepared);
    expect(simulated.error?.data).toMatchObject({ rawName: 'SimulationFailed', type: 'unknown' });
    expect(simulated.error?.data.label).not.toContain('wallet');
    const sent = await client.deploy(prepared);
    expect(sent.error?.data).toMatchObject({ rawName: 'SendUncertain', type: 'unknown' });
    expect(sent.error?.data.label).toContain('Check wallet activity before you launch again.');
  });
});

describe('local account', () => {
  test('returns SimulationFailed when the wallet cannot fill the transaction', async () => {
    const local = makeLocalAccount();
    const { client, wal } = setupDefaultClient({
      walletAccount: local,
      walletAccounts: [local.address],
      walletOverride: (req) => {
        if (req.method === 'eth_fillTransaction' || req.method === 'eth_estimateGas') {
          throw rpcError(3, 'execution reverted');
        }
      },
    });
    const prepared = await client.getDeployTransaction({ id: 'local-revert' });
    const res = await client.deploy(prepared);
    expect(res.error?.data.rawName).toBe('SimulationFailed');
    expect(res.error?.data.type).toBe('state');
    expect(sendMethodCount(wal)).toBe(0);
  });

  test('returns SendUncertain after one failed raw send', async () => {
    for (const reply of ['throw', 'bad-hash'] as const) {
      const local = makeLocalAccount();
      const { client, wal } = setupDefaultClient({
        walletAccount: local,
        walletAccounts: [local.address],
        walletOverride: (req) => {
          if (req.method !== 'eth_sendRawTransaction') return;
          if (reply === 'throw') throw rpcError(-32000, 'already known');
          return '0x1234';
        },
      });
      const prepared = await client.getDeployTransaction({ id: `local-${reply}` });
      const res = await client.deploy(prepared);
      expect(res.error?.data.rawName).toBe('SendUncertain');
      expect(res.error?.data.type).toBe('unknown');
      expect(wal.stub.count('eth_sendRawTransaction')).toBe(1);
    }
  });

  test('signs the reviewed target, value, data and chain', async () => {
    const account = makeLocalAccount();
    for (const chainId of [8453, 84532] as const) {
      const { client, wal } = setupDefaultClient({
        chainId,
        build,
        walletAccount: account,
        walletAccounts: [account.address],
        walletChain: null,
      });
      const sent = await prepareAndDeploy(client, { id: 'exact-local' });
      expect(sent.error).toBeUndefined();
      const raw = wal.stub.requests.find(({ method }) => method === 'eth_sendRawTransaction');
      const signed = parseTransaction((raw?.params as [Hex])[0]);
      expect({ ...signed, to: getAddress(signed.to as Address) }).toMatchObject({
        to: TARGET,
        data: TAGGED_DATA,
        value,
        chainId,
      });
    }
  });

  test('signs the launch chain when the node fills in another one', async () => {
    const account = makeLocalAccount();
    const { client, wal } = setupDefaultClient({
      walletAccount: account,
      walletAccounts: [account.address],
      walletOverride: ({ method, params }) => {
        if (method !== 'eth_fillTransaction') return;
        const [tx] = params as [Record<string, unknown>];
        const fees = { maxFeePerGas: '0x77359400', maxPriorityFeePerGas: '0x3b9aca00' };
        return {
          raw: '0x',
          tx: { ...tx, ...fees, input: tx.data, chainId: '0x1', nonce: '0x7', gas: '0x3d090' },
        };
      },
    });
    const sent = await prepareAndDeploy(client, { id: 'other-chain' });
    expect(sent.error).toBeUndefined();
    expect(wal.stub.count('eth_fillTransaction')).toBe(1);
    const raw = wal.stub.requests.find(({ method }) => method === 'eth_sendRawTransaction');
    expect(parseTransaction((raw?.params as [Hex])[0]).chainId).toBe(84532);
  });

  test('adds a gas margin and accepts a wallet with two RPC URLs', async () => {
    const account = makeLocalAccount();
    const { wal } = setupDefaultClient({
      walletAccount: account,
      walletAccounts: [account.address],
    });
    const provider = custom(wal.stub.provider);
    const client = new ExternalClanker<TestInput>({
      chainId: 84532,
      publicClient: createPublicHarness().client,
      wallet: createWalletClient({ account, chain: baseSepolia, transport: fallback([provider]) }),
      adapter: createStubAdapter<TestInput>().adapter,
      allowedTargets: [TARGET],
    });
    expect((await prepareAndDeploy(client, { id: 'two-urls' })).txHash).toBe(TX_HASH);
    const raw = wal.stub.requests.find(({ method }) => method === 'eth_sendRawTransaction');
    expect(parseTransaction((raw?.params as [Hex])[0]).gas).toBe(300_000n);
  });
});

describe('concurrent sends', () => {
  test('rejects a second deploy of the same preparation', async () => {
    const sendGate = createDeferred<Hex>();
    const { client, wal, adp } = setupDefaultClient({
      walletOverride: (req) => {
        if (req.method === 'eth_sendTransaction') return sendGate.promise;
      },
    });
    const prepared = await client.getDeployTransaction({ id: 'launch' });
    adp.resetCounts();

    const p1 = client.deploy(prepared);
    const p2 = client.deploy(prepared);

    const r2 = await p2;
    expect(r2.error?.data.rawName).toBe('InvalidPreparation');
    expect(r2.error?.data.type).toBe('state');

    sendGate.resolve(TX_HASH);
    const r1 = await p1;
    expect(r1.error).toBeUndefined();
    if (!r1.error) expect(r1.txHash).toBe(TX_HASH);
    expect(adp.buildCount).toBe(0);
    expect(wal.stub.count('eth_sendTransaction')).toBe(1);
  });

  test('allows different calls and blocks equal calls', async () => {
    const sendGate1 = createDeferred<Hex>();
    const sendGate2 = createDeferred<Hex>();
    let sendCalls = 0;
    const { client, wal } = setupDefaultClient({
      walletOverride: (req) => {
        if (req.method === 'eth_sendTransaction') {
          sendCalls += 1;
          return sendCalls === 1 ? sendGate1.promise : sendGate2.promise;
        }
      },
    });

    const a = await client.getDeployTransaction({ id: 'a', data: '0x11111111' });
    const b = await client.getDeployTransaction({ id: 'b', data: '0x22222222' });
    const distinct1 = client.deploy(a);
    const distinct2 = client.deploy(b);
    await Bun.sleep(15);
    expect(wal.stub.count('eth_sendTransaction')).toBe(2);
    sendGate1.resolve(TX_HASH);
    sendGate2.resolve(REPLACEMENT_HASH);
    const [res1, res2] = await Promise.all([distinct1, distinct2]);
    expect(res1.error).toBeUndefined();
    expect(res2.error).toBeUndefined();

    const overlapGate = createDeferred<Hex>();
    const overlap = setupDefaultClient({
      walletOverride: (req) => {
        if (req.method === 'eth_sendTransaction') return overlapGate.promise;
      },
    });
    const same1 = await overlap.client.getDeployTransaction({
      id: 'same-1',
      to: TARGET.toLowerCase() as Address,
      data: '0xAABBCCDD',
      value: 0n,
    });
    const same2 = await overlap.client.getDeployTransaction({
      id: 'same-2',
      to: TARGET,
      data: '0xaabbccdd',
      value: 1000n,
    });
    const overlapCall1 = overlap.client.deploy(same1);
    await Bun.sleep(15);
    const overlapRes2 = await overlap.client.deploy(same2);
    expect(overlapRes2.error?.data.rawName).toBe('InvalidPreparation');
    expect(overlapRes2.error?.data.type).toBe('state');

    overlapGate.resolve(TX_HASH);
    const overlapRes1 = await overlapCall1;
    expect(overlapRes1.error).toBeUndefined();
    expect(overlap.wal.stub.count('eth_sendTransaction')).toBe(1);
  });

  test('allows a new attempt after a failure', async () => {
    let rejectWallet = true;
    const { client } = setupDefaultClient({
      walletOverride: (req) => {
        if (req.method === 'eth_sendTransaction' && rejectWallet) {
          throw rpcError(4001, 'Rejected');
        }
      },
    });
    const input: TestInput = { id: 'retry' };

    const first = await prepareAndDeploy(client, input);
    expect(first.error?.data.rawName).toBe('UserRejected');

    rejectWallet = false;
    const second = await prepareAndDeploy(client, input);
    expect(second.error).toBeUndefined();
    if (!second.error) expect(second.txHash).toBe(TX_HASH);
  });

  test('blocks an equal call from a second preparation', async () => {
    const gate = createDeferred<Hex>();
    const { client, wal } = setupDefaultClient({
      walletOverride: (req) => (req.method === 'eth_sendTransaction' ? gate.promise : undefined),
    });
    const first = await client.getDeployTransaction({ id: 'launch' });
    const second = await client.getDeployTransaction({ id: 'launch' });
    const sent = client.deploy(first);
    await Bun.sleep(15);
    const blocked = await client.deploy(second);
    expect(blocked.error?.data.rawName).toBe('InvalidPreparation');
    expect(blocked.error?.data.label).toContain('This launch is in progress.');
    gate.resolve(TX_HASH);
    expect((await sent).error).toBeUndefined();
    expect(wal.stub.count('eth_sendTransaction')).toBe(1);
  });

  test('blocks an equal call from a second client', async () => {
    const pending = createDeferred<Hex>();
    const first = setupDefaultClient({
      walletOverride: (req) => (req.method === 'eth_sendTransaction' ? pending.promise : undefined),
    });
    const second = setupDefaultClient();
    const two = await second.client.getDeployTransaction({ id: 'two' });
    const sent = prepareAndDeploy(first.client, { id: 'one' });
    while (sendMethodCount(first.wal) === 0) await Bun.sleep(1);
    const blocked = await second.client.deploy(two);
    expect(blocked.error?.data.rawName).toBe('InvalidPreparation');
    expect(sendMethodCount(second.wal)).toBe(0);
    pending.resolve(TX_HASH);
    expect((await sent).txHash).toBe(TX_HASH);
  });

  test('allows an equal call from another account and on another chain', async () => {
    const pending = createDeferred<Hex>();
    const others = [{}, { walletAccount: OTHER_CALLER, walletAccounts: [OTHER_CALLER] }];
    const setups = [...others, { chainId: 8453 as const }].map((options) =>
      setupDefaultClient({
        ...options,
        walletOverride: (req) =>
          req.method === 'eth_sendTransaction' ? pending.promise : undefined,
      })
    );
    const sent = setups.map(({ client }) => prepareAndDeploy(client, { id: 'equal' }));
    await Bun.sleep(15);
    expect(setups.map(({ wal }) => sendMethodCount(wal))).toEqual([1, 1, 1]);
    pending.resolve(TX_HASH);
    for (const { error } of await Promise.all(sent)) expect(error).toBeUndefined();
  });
});
