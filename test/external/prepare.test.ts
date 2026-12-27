import { describe, expect, test } from 'bun:test';
import {
  type Address,
  BaseError,
  ChainDisconnectedError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  concatHex,
  ExecutionRevertedError,
  getAddress,
  type Hex,
  HttpRequestError,
  InsufficientFundsError,
  InternalRpcError,
  LimitExceededRpcError,
  maxUint256,
  numberToHex,
  ProviderDisconnectedError,
  RawContractError,
  ResourceUnavailableRpcError,
  SocketClosedError,
  stringToHex,
  TimeoutError,
  UnknownRpcError,
  WebSocketRequestError,
  zeroAddress,
} from 'viem';
import { base, mainnet } from 'viem/chains';
import { createNonceManager, jsonRpc } from 'viem/nonce';
import { ExternalClanker, type ExternalClankerConfig } from '../../src/external/index.js';
import {
  CALLER,
  createPlainClient,
  createPublicHarness,
  createStubAdapter,
  createWalletHarness,
  ERC8021_MARKER,
  makeLocalAccount,
  OTHER_CALLER,
  OTHER_TARGET,
  prepareAndDeploy,
  prepareAndSimulate,
  RAW_DATA,
  rejectError,
  rpcError,
  sendMethodCount,
  setupDefaultClient,
  TAG,
  TAGGED_DATA,
  TARGET,
  type TestInput,
  TOKEN_A,
  TOKEN_B,
} from './helpers.js';

describe('config', () => {
  test('checks the config once and keeps its own copy', async () => {
    const pub = createPublicHarness();
    const wal = createWalletHarness();
    const adp = createStubAdapter();
    const baseCfg = {
      chainId: 84532 as const,
      publicClient: pub.client,
      wallet: wal.client,
      adapter: adp.adapter,
      allowedTargets: [TARGET],
    };

    const sparseTargets = new Array<Address>(2);
    sparseTargets[1] = TARGET;

    const badConfigs: unknown[] = [
      null,
      { ...baseCfg, chainId: 1 },
      { ...baseCfg, chainId: '8453' },
      { ...baseCfg, chainId: 'toString' },
      { ...baseCfg, publicClient: null },
      { ...baseCfg, publicClient: { request: () => {} } },
      { ...baseCfg, adapter: { buildLaunch: () => {} } },
      { ...baseCfg, adapter: { parseLaunchReceipt: () => [] } },
      { ...baseCfg, wallet: undefined, caller: undefined },
      { ...baseCfg, wallet: wal.client, caller: CALLER },
      { ...baseCfg, wallet: {} },
      { ...baseCfg, wallet: undefined, caller: zeroAddress },
      { ...baseCfg, wallet: undefined, caller: 'bad' },
      { ...baseCfg, allowedTargets: 'not-array' },
      { ...baseCfg, allowedTargets: [zeroAddress] },
      { ...baseCfg, allowedTargets: ['bad'] },
      // Sparse array with a hole at index 0.
      { ...baseCfg, allowedTargets: sparseTargets },
      { ...baseCfg, builderCodes: 'bc_partner' },
      { ...baseCfg, builderCodes: [''] },
      { ...baseCfg, builderCodes: ['bc_one,bc_two'] },
      { ...baseCfg, builderCodes: ['a'.repeat(244)] },
    ];

    for (const cfg of badConfigs) {
      expect(() => new ExternalClanker(cfg as ExternalClankerConfig<TestInput>)).toThrow(TypeError);
    }

    // Mutating allowedTargets and config after construction has no effect.
    const mutableTargets: Address[] = [TARGET];
    const mutableConfig = {
      chainId: 84532 as const,
      publicClient: pub.client,
      wallet: wal.client,
      adapter: adp.adapter,
      allowedTargets: mutableTargets,
    };
    const client = new ExternalClanker<TestInput>(mutableConfig);
    mutableTargets.push(OTHER_TARGET);
    mutableTargets.length = 0;

    const ok = await client.getDeployTransaction({ id: 'ok', to: TARGET });
    expect(ok.to).toBe(TARGET);
    const blocked = await rejectError(
      client.getDeployTransaction({ id: 'blocked', to: OTHER_TARGET })
    );
    expect(blocked.data.rawName).toBe('TargetNotAllowed');

    // Mismatched client chain does not throw in constructor.
    const wrongChainPub = createPlainClient(async () => numberToHex(1), mainnet);
    const mismatchClient = new ExternalClanker<TestInput>({
      chainId: 84532,
      publicClient: wrongChainPub.client,
      caller: CALLER,
      adapter: adp.adapter,
      allowedTargets: [TARGET],
    });
    const chainErr = await rejectError(mismatchClient.getDeployTransaction({ id: 'chain' }));
    expect(chainErr.data.rawName).toBe('ChainMismatch');
  });
});

describe('builder codes', () => {
  const prepareWith = (builderCodes?: string[]) =>
    new ExternalClanker<TestInput>({
      chainId: 84532,
      publicClient: createPublicHarness().client,
      caller: CALLER,
      adapter: createStubAdapter<TestInput>().adapter,
      allowedTargets: [TARGET],
      builderCodes,
    }).getDeployTransaction({ id: 'codes' });

  test('adds the codes of the partner after the Clanker code, in one tag', async () => {
    const { data } = await prepareWith(['bc_partner', 'my-app']);
    const codes = 'bc_l9zlap1l,bc_partner,my-app';
    expect(data).toBe(
      concatHex([
        RAW_DATA,
        stringToHex(codes),
        numberToHex(codes.length),
        '0x00',
        `0x${ERC8021_MARKER}`,
      ])
    );
  });

  test('does not repeat a code', async () => {
    expect((await prepareWith(['bc_l9zlap1l'])).data).toBe(TAGGED_DATA);
    expect((await prepareWith([])).data).toBe(TAGGED_DATA);
    expect((await prepareWith(['app', 'app'])).data).toBe((await prepareWith(['app'])).data);
  });

  test('accepts the longest tag', async () => {
    const { data } = await prepareWith(['a'.repeat(243)]);
    expect(data.endsWith(`ff00${ERC8021_MARKER}`)).toBe(true);
  });
});

describe('preflight', () => {
  test('rejects a wallet without an account; a caller needs no wallet', async () => {
    const { client, wal, adp } = setupDefaultClient({ walletAccounts: [] });

    const prepErr = await rejectError(client.getDeployTransaction({ id: 'launch' }));
    expect(prepErr.data.rawName).toBe('AccountMismatch');
    expect(prepErr.data.type).toBe('state');

    expect(adp.buildCount).toBe(0);
    expect(sendMethodCount(wal)).toBe(0);

    const callerSetup = setupDefaultClient({ callerMode: true });
    const prepared = await callerSetup.client.getDeployTransaction({ id: 'caller' });
    expect(prepared.caller).toBe(CALLER);
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(Object.isFrozen(prepared.expectedTokens)).toBe(true);

    const callerSim = await callerSetup.client.deploySimulate(prepared);
    expect(callerSim.error).toBeUndefined();
    if (!callerSim.error) {
      expect(callerSim.request).toBe(prepared);
      expect(callerSim.gas).toBe(250_000n);
    }
  });

  test('returns AccountMismatch when the configured and active accounts differ', async () => {
    const { client, wal, adp } = setupDefaultClient({
      walletAccount: CALLER,
      walletAccounts: [OTHER_CALLER],
    });

    const err = await rejectError(client.getDeployTransaction({ id: 'launch' }));
    expect(err.data.rawName).toBe('AccountMismatch');
    expect(err.data.type).toBe('state');
    expect(adp.buildCount).toBe(0);
    expect(sendMethodCount(wal)).toBe(0);
  });

  test('returns ChainMismatch when the public or wallet chain differs', async () => {
    const wrongPubConfigured = setupDefaultClient({ publicChain: base });
    const err1 = await rejectError(wrongPubConfigured.client.getDeployTransaction({ id: '1' }));
    expect(err1.data.rawName).toBe('ChainMismatch');
    expect(err1.data.type).toBe('state');
    expect(wrongPubConfigured.adp.buildCount).toBe(0);

    const wrongPubLive = setupDefaultClient({ publicChain: null });
    wrongPubLive.pub.state.chainId = 8453;
    const err2 = await rejectError(wrongPubLive.client.getDeployTransaction({ id: '2' }));
    expect(err2.data.rawName).toBe('ChainMismatch');
    expect(err2.data.type).toBe('state');
    expect(wrongPubLive.adp.buildCount).toBe(0);

    const wrongWalletLive = setupDefaultClient({ walletChain: null });
    wrongWalletLive.wal.state.chainId = 1;
    const err3 = await rejectError(wrongWalletLive.client.getDeployTransaction({ id: '3' }));
    expect(err3.data.rawName).toBe('ChainMismatch');
    expect(err3.data.type).toBe('state');
    expect(wrongWalletLive.adp.buildCount).toBe(0);
    expect(sendMethodCount(wrongWalletLive.wal)).toBe(0);
  });

  test('returns NetworkError when a read fails during the preparation', async () => {
    const preflightFail = setupDefaultClient({
      publicOverride: (req) => {
        if (req.method === 'eth_chainId') {
          throw new HttpRequestError({ url: 'http://stub', status: 503 });
        }
      },
    });
    const err1 = await rejectError(preflightFail.client.getDeployTransaction({ id: '1' }));
    expect(err1.data.rawName).toBe('NetworkError');
    expect(err1.data.type).toBe('unknown');
    expect(preflightFail.adp.buildCount).toBe(0);

    const adapterNetFail = setupDefaultClient({
      build: async () => {
        throw new TimeoutError({ body: {}, url: 'http://stub' });
      },
    });
    const err2 = await rejectError(adapterNetFail.client.getDeployTransaction({ id: '2' }));
    expect(err2.data.rawName).toBe('NetworkError');
    expect(err2.data.type).toBe('unknown');
    expect(sendMethodCount(adapterNetFail.wal)).toBe(0);
  });

  test('separates a revert from a network failure', async () => {
    const executionWrapped = [
      new ExecutionRevertedError({ cause: new InternalRpcError(new Error('rpc')) }),
      new ContractFunctionRevertedError({ abi: [], functionName: 'launch' }),
      new RawContractError({ data: '0x12345678' }),
      new InsufficientFundsError({ cause: new UnknownRpcError(new Error('rpc')) }),
      new ContractFunctionZeroDataError({ functionName: 'launch' }),
    ];
    for (const err of executionWrapped) {
      const { client } = setupDefaultClient({
        build: async () => {
          throw err;
        },
      });
      const out = await rejectError(client.getDeployTransaction({ id: 'exec' }));
      expect(out.data.rawName).toBe('InvalidInput');
      expect(out.data.type).toBe('caller');
    }

    const networkErrors = [
      new HttpRequestError({ url: 'http://stub', status: 503 }),
      new TimeoutError({ body: {}, url: 'http://stub' }),
      new WebSocketRequestError({ url: 'ws://stub' }),
      new SocketClosedError({ url: 'ws://stub' }),
      new LimitExceededRpcError(new Error('rate limit')),
      new InternalRpcError(new Error('internal')),
      new ResourceUnavailableRpcError(new Error('unavailable')),
      new ProviderDisconnectedError(new Error('disconnected')),
      new ChainDisconnectedError(new Error('chain disconnected')),
      new UnknownRpcError(new Error('unknown')),
    ];
    for (const err of networkErrors) {
      const { client } = setupDefaultClient({
        build: async () => {
          throw err;
        },
      });
      const out = await rejectError(client.getDeployTransaction({ id: 'net' }));
      expect(out.data.rawName).toBe('NetworkError');
      expect(out.data.type).toBe('unknown');
    }

    // A network failure before the send.
    let failWalletChain = false;
    const { client, wal } = setupDefaultClient({
      walletOverride: (req) => {
        if (failWalletChain && req.method === 'eth_chainId') {
          throw new ProviderDisconnectedError(new Error('offline'));
        }
      },
    });
    const prepared = await client.getDeployTransaction({ id: 'presend' });
    failWalletChain = true;
    const deployRes = await client.deploy(prepared);
    expect(deployRes.error?.data.rawName).toBe('NetworkError');
    expect(deployRes.error?.data.type).toBe('unknown');
    expect(deployRes.error?.data.label.toLowerCase()).toContain('network read');
    expect(sendMethodCount(wal)).toBe(0);
  });

  test('returns AccountMismatch when the wallet returns no valid account', async () => {
    for (const reply of ['4100', 'null', 'invalid'] as const) {
      const { client } = setupDefaultClient({
        walletAccount: null,
        walletOverride: (req) => {
          if (req.method !== 'eth_accounts') return;
          if (reply === '4100') throw rpcError(4100, 'Unauthorized');
          return reply === 'invalid' ? ['0x1234'] : null;
        },
      });
      const err = await rejectError(client.getDeployTransaction({ id: `accounts-${reply}` }));
      expect(err.data.rawName).toBe('AccountMismatch');
      expect(err.data.type).toBe('state');
    }
  });

  test('returns NetworkError when the chain read fails without a wallet', async () => {
    const { client } = setupDefaultClient({
      callerMode: true,
      publicOverride: (req) => {
        if (req.method === 'eth_chainId') throw rpcError(-32000, 'header not found');
      },
    });
    const err = await rejectError(client.getDeployTransaction({ id: 'caller-chain' }));
    expect(err.data.rawName).toBe('NetworkError');
    expect(err.data.type).toBe('unknown');
  });

  test('returns NetworkError when the wallet cannot read its accounts', async () => {
    const { client } = setupDefaultClient({
      walletOverride: (req) => {
        if (req.method === 'eth_accounts')
          throw new ProviderDisconnectedError(new Error('offline'));
      },
    });
    const err = await rejectError(client.getDeployTransaction({ id: 'offline' }));
    expect(err.data.rawName).toBe('NetworkError');
  });
});

describe('build', () => {
  test('returns InvalidInput when the adapter rejects the input', async () => {
    const { client, wal } = setupDefaultClient({
      build: async () => {
        throw new Error('Symbol is empty.');
      },
    });
    const err = await rejectError(client.getDeployTransaction({ id: 'launch' }));
    expect(err.data.rawName).toBe('InvalidInput');
    expect(err.data.type).toBe('caller');
    expect(err.data.label).toBe('Symbol is empty.');
    expect(sendMethodCount(wal)).toBe(0);
  });

  test('has a label when the error of the adapter has no message', async () => {
    const { client } = setupDefaultClient({
      build: async () => {
        throw new Error();
      },
    });
    const err = await rejectError(client.getDeployTransaction({ id: 'launch' }));
    expect(err.data.label).toBe('The adapter rejected the input.');
  });

  test('gives the adapter a checksum address', async () => {
    const account = makeLocalAccount();
    const address = account.address.toLowerCase() as Address;
    let caller: Address | undefined;
    const { client } = setupDefaultClient({
      walletAccount: { ...account, address },
      build: async (_input, context) => {
        caller = context.caller;
        return { to: TARGET, data: RAW_DATA, value: 0n, expectedTokens: [TOKEN_A] };
      },
    });
    await client.getDeployTransaction({ id: 'lowercase' });
    expect(caller).toBe(account.address);
  });

  test('returns InvalidCall when the adapter returns an invalid call', async () => {
    const badResults: unknown[] = [
      null,
      { to: zeroAddress, data: RAW_DATA, value: 0n, expectedTokens: [TOKEN_A] },
      { to: 'not-an-address', data: RAW_DATA, value: 0n, expectedTokens: [TOKEN_A] },
      { to: TARGET, data: '0x', value: 0n, expectedTokens: [TOKEN_A] },
      { to: TARGET, data: '0x123', value: 0n, expectedTokens: [TOKEN_A] },
      { to: TARGET, data: TAGGED_DATA, value: 0n, expectedTokens: [TOKEN_A] },
      { to: TARGET, data: RAW_DATA, value: -1n, expectedTokens: [TOKEN_A] },
      { to: TARGET, data: RAW_DATA, value: maxUint256 + 1n, expectedTokens: [TOKEN_A] },
      { to: TARGET, data: RAW_DATA, value: 0n, expectedTokens: [] },
      { to: TARGET, data: RAW_DATA, value: 0n, expectedTokens: [zeroAddress] },
      {
        to: TARGET,
        data: RAW_DATA,
        value: 0n,
        expectedTokens: [TOKEN_A, TOKEN_A.toLowerCase()],
      },
      {
        get to() {
          throw new Error('Getter failed');
        },
      },
    ];

    for (const bad of badResults) {
      const { client, wal } = setupDefaultClient({
        build: async () => bad as never,
      });
      const err = await rejectError(client.getDeployTransaction({ id: 'launch' }));
      expect(err.data.rawName).toBe('InvalidCall');
      expect(err.data.type).toBe('caller');
      expect(sendMethodCount(wal)).toBe(0);
    }
  });

  test('returns TargetNotAllowed for a target that is not approved', async () => {
    const { client, wal } = setupDefaultClient({
      allowedTargets: [TARGET],
      build: async () => ({
        to: OTHER_TARGET,
        data: RAW_DATA,
        value: 0n,
        expectedTokens: [TOKEN_A],
      }),
    });
    const err = await rejectError(client.getDeployTransaction({ id: 'launch' }));
    expect(err.data.rawName).toBe('TargetNotAllowed');
    expect(err.data.type).toBe('caller');
    expect(sendMethodCount(wal)).toBe(0);

    const emptyTargets = setupDefaultClient({ allowedTargets: [] });
    const errEmpty = await rejectError(emptyTargets.client.getDeployTransaction({ id: 'empty' }));
    expect(errEmpty.data.rawName).toBe('TargetNotAllowed');
    expect(errEmpty.data.type).toBe('caller');
  });

  test('checks the call data, the value and the addresses', async () => {
    const customSuffix = `0x12345678abcd${ERC8021_MARKER.toUpperCase()}` as Hex;
    const taggedAdapter = setupDefaultClient({
      build: async () => ({
        to: TARGET,
        data: customSuffix,
        value: 0n,
        expectedTokens: [TOKEN_A],
      }),
    });
    const errMarker = await rejectError(
      taggedAdapter.client.getDeployTransaction({ id: 'marker' })
    );
    expect(errMarker.data.rawName).toBe('InvalidCall');

    // A mixed case address with a wrong checksum and a maxUint256 value succeed and checksum cleanly.
    const unchecksummedTarget = '0xAbCdEfAbCdEfAbCdEfAbCdEfAbCdEfAbCdEfAbCd' as Address;
    const unchecksummedToken = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd' as Address;
    const { client } = setupDefaultClient({
      allowedTargets: [unchecksummedTarget],
      build: async () => ({
        to: unchecksummedTarget,
        data: '0xaabbccdd',
        value: maxUint256,
        expectedTokens: [unchecksummedToken],
      }),
    });
    const prepared = await client.getDeployTransaction({ id: 'ok' });
    expect(prepared.to).toBe(getAddress(unchecksummedTarget));
    expect(prepared.expectedTokens[0]).toBe(getAddress(unchecksummedToken));
    expect(prepared.value).toBe(maxUint256);
    expect(prepared.data.toLowerCase()).toBe(concatHex(['0xaabbccdd', TAG]).toLowerCase());
  });

  test('returns InvalidInput when the adapter throws at once', async () => {
    const { client, wal } = setupDefaultClient({
      build: () => {
        throw new Error('Symbol is empty.');
      },
    });
    const syncAdapter = new ExternalClanker<TestInput>({
      chainId: 84532,
      publicClient: createPublicHarness().client,
      wallet: wal.client,
      adapter: {
        buildLaunch: () => {
          throw new Error('Symbol is empty.');
        },
        parseLaunchReceipt: () => [],
      },
      allowedTargets: [TARGET],
    });
    for (const launcher of [client, syncAdapter]) {
      const err = await rejectError(launcher.getDeployTransaction({ id: 'sync-throw' }));
      expect(err.data).toMatchObject({
        rawName: 'InvalidInput',
        label: 'Symbol is empty.',
      });
    }
    expect(sendMethodCount(wal)).toBe(0);
  });
});

describe('simulate', () => {
  test('returns SimulationFailed when the tagged call reverts', async () => {
    const { client, wal } = setupDefaultClient({
      publicOverride: (req) => {
        if (req.method === 'eth_call') {
          throw rpcError(3, 'execution reverted: LimitExceeded');
        }
      },
    });
    const prepared = await client.getDeployTransaction({ id: 'launch' });
    const sim = await client.deploySimulate(prepared);
    expect(sim.error?.data.rawName).toBe('SimulationFailed');
    expect(sim.error?.data.type).toBe('state');
    expect(sendMethodCount(wal)).toBe(0);
  });

  test('returns NetworkError when a read fails', async () => {
    const { client, wal } = setupDefaultClient({
      publicOverride: (req) => {
        if (req.method === 'eth_estimateGas') {
          throw new HttpRequestError({ url: 'http://stub', status: 502 });
        }
      },
    });
    const prepared = await client.getDeployTransaction({ id: 'launch' });
    const sim = await client.deploySimulate(prepared);
    expect(sim.error?.data.rawName).toBe('NetworkError');
    expect(sim.error?.data.type).toBe('unknown');
    expect(sendMethodCount(wal)).toBe(0);
  });

  test('simulates from the caller address and leaves the nonce manager unchanged', async () => {
    let nonceConsumed = 0;
    const baseNonce = createNonceManager({ source: jsonRpc() });
    const trackedNonceManager: typeof baseNonce = {
      ...baseNonce,
      async consume(args) {
        nonceConsumed += 1;
        return baseNonce.consume(args);
      },
    };
    const local = makeLocalAccount();
    local.nonceManager = trackedNonceManager;

    const { client, pub, wal } = setupDefaultClient({
      walletAccount: local,
      walletAccounts: [local.address],
      walletDataSuffix: '0x11223344',
    });

    const prepared = await client.getDeployTransaction({ id: 'launch' });
    pub.stub.clear();
    wal.stub.clear();

    const sim = await client.deploySimulate(prepared);
    expect(sim.error).toBeUndefined();
    expect(nonceConsumed).toBe(0);
    expect(pub.stub.count('eth_call')).toBe(1);
    expect(pub.stub.count('eth_estimateGas')).toBe(1);
    expect(pub.stub.count('eth_getTransactionCount')).toBe(0);
    expect(pub.stub.count('eth_fillTransaction')).toBe(0);
    expect(pub.stub.count('eth_getBlockByNumber')).toBe(0);

    // Local account still checks eth_chainId on wallet before send.
    wal.stub.clear();
    wal.state.chainId = 1;
    const wrongLive = await client.deploy(prepared);
    expect(wrongLive.error?.data.rawName).toBe('ChainMismatch');
    expect(wal.stub.count('eth_chainId')).toBeGreaterThanOrEqual(1);
    expect(wal.stub.count('eth_sendRawTransaction')).toBe(0);

    // JSON-RPC wallet ignores client dataSuffix and never double-tags.
    const rpcWal = setupDefaultClient({ walletDataSuffix: '0x99887766' });
    const rpcPrepared = await rpcWal.client.getDeployTransaction({ id: 'rpc' });
    const rpcSent = await rpcWal.client.deploy(rpcPrepared);
    expect(rpcSent.error).toBeUndefined();
    const sentReq = rpcWal.wal.stub.requests.find((r) => r.method === 'eth_sendTransaction');
    const sentTx = (sentReq?.params as Array<{ data: Hex; gas?: Hex }>)[0];
    expect(sentTx?.data).toBe(rpcPrepared.data);
    expect(sentTx?.gas).toBeUndefined();
  });

  test('keeps the viem error as the cause', async () => {
    const { client } = setupDefaultClient({
      publicOverride: (req) => {
        if (req.method === 'eth_call') throw rpcError(3, 'execution reverted', '0xdeadbeef');
      },
    });
    const sim = await prepareAndSimulate(client, { id: 'cause' });
    expect(sim.error?.data.rawName).toBe('SimulationFailed');
    expect(sim.error?.cause).toBeInstanceOf(BaseError);
    const revert = (sim.error?.cause as BaseError).walk(
      (c) => (c as { data?: unknown }).data === '0xdeadbeef'
    );
    expect(revert).toBeTruthy();
  });

  test('rejects a launch contract without code', async () => {
    const { client, pub, wal } = setupDefaultClient();
    pub.state.code = '0x';
    const sim = await prepareAndSimulate(client, { id: 'no-code' });
    expect(sim.error?.data.rawName).toBe('SimulationFailed');
    expect(sim.error?.data.type).toBe('state');
    const res = await prepareAndDeploy(client, { id: 'no-code-send' });
    expect(res.error?.data.rawName).toBe('SimulationFailed');
    expect(sendMethodCount(wal)).toBe(0);
  });

  test('rejects a used or foreign preparation and a wrong chain', async () => {
    const { client, wal } = setupDefaultClient({ walletChain: null });
    const chainCase = await client.getDeployTransaction({ id: 'chain' });
    wal.state.chainId = 8453;
    expect((await client.deploySimulate(chainCase)).error?.data.rawName).toBe('ChainMismatch');
    wal.state.chainId = 84532;

    const spent = await client.getDeployTransaction({ id: 'spent' });
    await client.deploy(spent);
    expect((await client.deploySimulate(spent)).error?.data.rawName).toBe('InvalidPreparation');

    const other = setupDefaultClient();
    const foreign = await other.client.getDeployTransaction({ id: 'foreign' });
    expect((await client.deploySimulate(foreign)).error?.data.rawName).toBe('InvalidPreparation');
  });

  test('returns AlreadyLaunched when a predicted token exists', async () => {
    const { client, pub } = setupDefaultClient({
      build: async () => ({
        to: TARGET,
        data: RAW_DATA,
        value: 0n,
        expectedTokens: [TOKEN_A, TOKEN_B],
      }),
    });
    pub.state.launchedTokens.add(TOKEN_B);
    const { request, error } = await prepareAndSimulate(client, { id: 'launched' });
    expect(request).toBeUndefined();
    expect(error?.data).toMatchObject({ rawName: 'AlreadyLaunched', type: 'state' });
    expect(error?.data.label).toContain('Check wallet activity before you launch again.');
    expect(pub.stub.count('eth_call')).toBe(0);
  });

  test('rejects a launch value that is higher than the balance', async () => {
    const { client, pub } = setupDefaultClient();
    pub.state.balance = 4n;
    const high = await client.getDeployTransaction({ id: 'high', value: 5n });
    const { error } = await client.deploySimulate(high);
    expect(error?.data).toMatchObject({ rawName: 'SimulationFailed', type: 'state' });
    expect(error?.data.label).toContain('does not have enough ETH');
    expect(pub.stub.count('eth_call')).toBe(0);

    // A smart wallet can launch without ETH for gas, so only the launch value counts.
    const equal = await client.getDeployTransaction({ id: 'equal', value: 4n });
    expect((await client.deploySimulate(equal)).error).toBeUndefined();
  });

  test('shows the low balance error of a node', async () => {
    const { client } = setupDefaultClient({
      publicOverride: (req) => {
        if (req.method === 'eth_call')
          throw rpcError(-32000, 'insufficient funds for gas * price + value');
      },
    });
    const { error } = await prepareAndSimulate(client, { id: 'funds' });
    expect(error?.data).toMatchObject({ rawName: 'SimulationFailed', type: 'state' });
    expect(error?.data.label).toContain('exceeds the balance of the account');
  });

  test('shows the revert reason of the launch contract', async () => {
    const { client } = setupDefaultClient({
      publicOverride: (req) => {
        if (req.method === 'eth_call') throw rpcError(3, 'execution reverted: Buy is too large');
      },
    });
    const { error } = await prepareAndSimulate(client, { id: 'reason' });
    expect(error?.data.label).toContain('Buy is too large');
  });

  test('asks to try again when the node of a wallet provider is behind', async () => {
    for (const code of [-32000, -32001]) {
      const { client } = setupDefaultClient({
        publicOverride: (req) => {
          if (req.method === 'eth_call') throw rpcError(code, 'header not found');
        },
      });
      const { error } = await prepareAndSimulate(client, { id: 'behind' });
      expect(error?.data).toMatchObject({ rawName: 'NetworkError', type: 'unknown' });
    }
  });
});
