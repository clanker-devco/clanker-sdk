import {
  type Address,
  type Client,
  concatHex,
  type Hex,
  isAddressEqual,
  isHash,
  type PublicClient,
  publicActions,
} from 'viem';
import { attributionTag, parseConfig, parseLaunchCall, parseSavedLaunch } from './config.js';
import { confirmLaunch, getLaunchReceipt } from './confirm.js';
import {
  CHECK_WALLET,
  errorText,
  isNetworkError,
  launchError,
  networkError,
  simulationError,
  toLaunchError,
} from './errors.js';
import type {
  ConfirmationError,
  ConfirmedLaunch,
  ExternalChainId,
  ExternalClankerConfig,
  ExternalLaunchAdapter,
  LaunchResult,
  LaunchSimulation,
  LaunchSnapshot,
  LaunchSubmission,
  PreparedLaunch,
  SimulationError,
  SubmissionError,
} from './types.js';
import { activeAccount, requireChain, requireWallet, sendLaunch } from './wallet.js';

export type * from './types.js';

/** Calls that wait for a wallet. All clients share it, because a page can make a new client. */
const activeCalls = new Set<string>();

const invalidPreparation = () =>
  launchError(
    'InvalidPreparation',
    `A prepared launch works once, and only as the original object. ${CHECK_WALLET}`
  );

/**
 * Sends the launch call of a partner launchpad through the SDK. The SDK adds the Clanker
 * attribution tag, checks the call, sends it from the user's wallet and confirms the launch event.
 */
export class ExternalClanker<Input> {
  private readonly chainId: ExternalChainId;
  private readonly publicClient: PublicClient;
  private readonly adapter: ExternalLaunchAdapter<Input>;
  private readonly allowedTargets: ReadonlySet<Address>;
  private readonly wallet?: Client;
  private readonly configuredCaller?: Address;
  private readonly tag: Hex;
  /** Launches that this client prepared and did not send. */
  private readonly prepared = new WeakSet<PreparedLaunch>();

  constructor(config: ExternalClankerConfig<Input>) {
    const { chainId, publicClient, adapter, allowedTargets, wallet, caller, builderCodes } =
      parseConfig(config);
    this.chainId = chainId;
    this.publicClient = publicClient.extend(publicActions) as unknown as PublicClient;
    this.adapter = adapter;
    this.allowedTargets = new Set(allowedTargets);
    this.wallet = wallet;
    this.configuredCaller = caller;
    this.tag = attributionTag(builderCodes);
  }

  /**
   * Prepare the tagged launch call. It throws a `LaunchError` and sends nothing. Save the result
   * before the send: the predicted tokens show if an uncertain send became a launch.
   */
  async getDeployTransaction(input: Input): Promise<PreparedLaunch> {
    const launch = await this.build(input);
    this.prepared.add(launch);
    return launch;
  }

  /** Simulate a prepared launch. It sends nothing, and `deploy` can still send the launch. */
  async deploySimulate(
    launch: PreparedLaunch
  ): Promise<LaunchResult<LaunchSimulation, SimulationError>> {
    try {
      if (!this.prepared.has(launch)) throw invalidPreparation();
      await this.checkCaller(launch);
      return Object.freeze({ request: launch, gas: await this.simulate(launch) });
    } catch (error) {
      return { error: toLaunchError(error, 'SimulationFailed') };
    }
  }

  /**
   * Send a prepared launch. It works once, also when the send fails.
   *
   * Keep the launch button off while `deploy` and `waitForTransaction` run. Build each retry with
   * the same salt: the same token cannot launch twice, so the user cannot pay for two.
   */
  async deploy(launch: PreparedLaunch): Promise<LaunchResult<LaunchSubmission, SubmissionError>> {
    try {
      if (!this.prepared.delete(launch)) throw invalidPreparation();
      return await this.send(launch, requireWallet(this.wallet));
    } catch (error) {
      const label = `Something went wrong. ${CHECK_WALLET}`;
      return { error: toLaunchError(error, 'SendUncertain', label) };
    }
  }

  /** Confirm a launch from its saved request, for example after a page reload. It sends nothing. */
  async waitForTransaction(
    txHash: Hex,
    request: LaunchSnapshot
  ): Promise<LaunchResult<ConfirmedLaunch, ConfirmationError>> {
    try {
      if (!isHash(txHash))
        throw launchError('LaunchUnconfirmed', 'The transaction hash is invalid.');
      const launch = parseSavedLaunch(request);
      if (!this.isOwnLaunch(launch))
        throw launchError(
          'LaunchUnconfirmed',
          'The saved launch has another chain, caller or launch contract than this client.'
        );
      return await this.confirmation(txHash, launch)();
    } catch (error) {
      return { error: toLaunchError(error, 'ReceiptUnavailable') };
    }
  }

  /** Checks the chain of each client and returns the address that launches. */
  private async caller(): Promise<Address> {
    await requireChain(
      this.publicClient,
      this.chainId,
      'The public client is not on the launch chain.'
    );
    if (!this.wallet) return this.configuredCaller as Address;
    await requireChain(this.wallet, this.chainId, 'Switch the wallet to the launch chain.');
    return activeAccount(this.wallet);
  }

  private async checkCaller(launch: LaunchSnapshot) {
    if (!isAddressEqual(await this.caller(), launch.caller))
      throw launchError('AccountMismatch', 'Connect the account that prepared the launch.');
  }

  private isOwnLaunch({ chainId, caller, to }: LaunchSnapshot) {
    return (
      chainId === this.chainId &&
      this.allowedTargets.has(to) &&
      (!this.configuredCaller || caller === this.configuredCaller)
    );
  }

  private async build(input: Input): Promise<PreparedLaunch> {
    const { chainId, publicClient } = this;
    const caller = await this.caller();
    let call: unknown;
    try {
      call = await this.adapter.buildLaunch(input, { caller, chainId, publicClient });
    } catch (cause) {
      if (isNetworkError(cause))
        throw networkError(cause, 'A network read failed while the adapter built the launch.');
      const label = errorText(cause) || 'The adapter rejected the input.';
      throw launchError('InvalidInput', label, { cause });
    }
    const { to, value, data: rawData, expectedTokens } = parseLaunchCall(call);
    if (!this.allowedTargets.has(to))
      throw launchError('TargetNotAllowed', 'The launch contract is not on the approved list.');
    return Object.freeze({
      chainId,
      caller,
      to,
      value,
      rawData,
      data: concatHex([rawData, this.tag]),
      expectedTokens,
    }) as PreparedLaunch;
  }

  private async simulate({ caller, to, data, value, expectedTokens }: LaunchSnapshot) {
    const tx = { account: caller, to, data, value };
    const hasCode = async (address: Address) =>
      (await this.publicClient.getCode({ address })) !== undefined;
    try {
      const [balance, isDeployed, ...launched] = await Promise.all([
        this.publicClient.getBalance({ address: caller }),
        ...[to, ...expectedTokens].map(hasCode),
      ]);
      // A call to an address without code succeeds and keeps the value.
      if (!isDeployed)
        throw launchError('SimulationFailed', 'The launch contract has no code on this chain.');
      if (launched.includes(true))
        throw launchError(
          'AlreadyLaunched',
          `The predicted token already exists. An earlier attempt can be the launch. ${CHECK_WALLET}`
        );
      if (balance < value)
        throw launchError('SimulationFailed', 'The wallet does not have enough ETH to launch.');
      await this.publicClient.call(tx);
      return await this.publicClient.estimateGas(tx);
    } catch (error) {
      throw simulationError(error);
    }
  }

  private async send(launch: PreparedLaunch, wallet: Client) {
    const { chainId, caller, to, data } = launch;
    const call = [chainId, caller, to, data].join().toLowerCase();
    // Two equal launches must not wait for a wallet at the same time.
    if (activeCalls.has(call))
      throw launchError('InvalidPreparation', `This launch is in progress. ${CHECK_WALLET}`);
    activeCalls.add(call);
    // The connected accounts and the chain can change at any time, so check just before each send.
    const recheck = () => this.checkCaller(launch);
    try {
      // On another chain the simulation reads the wrong contracts, so check before it too.
      await recheck();
      await this.simulate(launch);
      await recheck();
      return this.submission(await sendLaunch(wallet, launch, recheck), launch);
    } finally {
      activeCalls.delete(call);
    }
  }

  private submission(txHash: Hex, request: PreparedLaunch): LaunchSubmission {
    return Object.freeze({
      txHash,
      request,
      expectedTokens: request.expectedTokens,
      waitForTransaction: this.confirmation(txHash, request),
    });
  }

  /** Returns a function that waits for the launch. It keeps the mined hash and the confirmation. */
  private confirmation(txHash: Hex, launch: LaunchSnapshot) {
    const { chainId, publicClient, adapter } = this;
    let minedHash: Hex | undefined;
    let confirmed: ConfirmedLaunch | undefined;
    return async (): Promise<LaunchResult<ConfirmedLaunch, ConfirmationError>> => {
      if (confirmed) return confirmed;
      try {
        const receipt = await getLaunchReceipt(publicClient, { chainId, txHash, minedHash });
        minedHash = receipt.transactionHash;
        confirmed = await confirmLaunch(receipt, launch, { publicClient, adapter });
        return confirmed;
      } catch (cause) {
        const error = toLaunchError(cause, 'ReceiptUnavailable');
        return { error: minedHash ? Object.assign(error, { minedHash }) : error };
      }
    };
  }
}
