import type { Address, Client, Hex, PublicClient, TransactionReceipt } from 'viem';
import type { ClankerError } from '../utils/errors.js';

/** Base and Base Sepolia. */
export type ExternalChainId = 8453 | 84532;

/** Implemented by a partner launchpad. The SDK never sends anything from these methods. */
export interface ExternalLaunchAdapter<Input> {
  /**
   * Builds the launch call without an attribution tag. The launch contract must accept extra bytes
   * after the call, because the SDK adds the tag there.
   *
   * Return the same call for the same input, caller and chain. With a new salt for each build, a
   * double click can launch two tokens.
   *
   * Throw an error with a short message, because the SDK shows it to the user. Keep a viem error as
   * the `cause`: it tells the SDK that a network read failed.
   */
  buildLaunch(
    input: Input,
    context: { caller: Address; chainId: number; publicClient: PublicClient }
  ): Promise<{ to: Address; data: Hex; value: bigint; expectedTokens: readonly Address[] }>;
  /**
   * Reads the launched tokens from the launch event, in the order of `expectedTokens`. The launch
   * contract and each new token must emit an event in the launch transaction.
   *
   * Throw if the receipt has no launch by `context.caller`. Do not use the sender of the
   * transaction, because a smart wallet launches through another contract.
   */
  parseLaunchReceipt(
    receipt: TransactionReceipt,
    context: { caller: Address; chainId: number; to: Address; publicClient: PublicClient }
  ): readonly Address[] | Promise<readonly Address[]>;
}

export type ExternalClankerConfig<Input> = {
  chainId: ExternalChainId;
  /** The SDK checks the chain of this client before a launch and before a confirmation. */
  publicClient: Client;
  adapter: ExternalLaunchAdapter<Input>;
  /** Approved destinations on this chain, independent of the adapter result. */
  allowedTargets: readonly Address[];
  /**
   * Your own Base builder codes. The SDK adds them to the Clanker tag. It does not use the
   * `dataSuffix` of a browser wallet or a server key client.
   */
  builderCodes?: readonly string[];
} & (
  | {
      /**
       * Sends the launch. A local account needs a `nonceManager` to send more than one launch at a
       * time, and viem 2.50.3 or later. A smart account needs a client with its own
       * `sendTransaction`, for example the client of Privy or permissionless.
       */
      wallet: Client;
      caller?: never;
    }
  | { caller: Address; wallet?: never }
);

declare class PreparationIdentity {
  private readonly prepared: true;
}

export type LaunchSnapshot = {
  readonly chainId: ExternalChainId;
  readonly caller: Address;
  readonly to: Address;
  /** JSON cannot hold a `bigint`: save a decimal string and restore it with `BigInt`. */
  readonly value: bigint;
  readonly rawData: Hex;
  /** Final calldata, including the attribution tag exactly once. */
  readonly data: Hex;
  readonly expectedTokens: readonly Address[];
};

/** Only the original object from `getDeployTransaction` can be simulated and sent. */
export type PreparedLaunch = LaunchSnapshot & PreparationIdentity;

export type PreflightError =
  | 'InvalidInput'
  | 'NetworkError'
  | 'ChainMismatch'
  | 'AccountMismatch'
  | 'TargetNotAllowed'
  | 'InvalidCall'
  | 'InvalidPreparation';

/** `AlreadyLaunched`: a predicted token exists, so an earlier attempt can be the launch. */
export type SimulationError = PreflightError | 'SimulationFailed' | 'AlreadyLaunched';

export type SubmissionError = SimulationError | 'WalletRequired' | 'UserRejected' | 'SendUncertain';

export type ConfirmationError = 'ReceiptUnavailable' | 'LaunchFailed' | 'LaunchUnconfirmed';

export type LaunchError<Code extends string> = ClankerError & {
  readonly data: { readonly rawName: Code };
  /**
   * The mined transaction, when a confirmation fails after it found the receipt. It differs from the
   * sent hash when the wallet replaced the transaction. Save it, and confirm with it after a reload.
   */
  readonly minedHash?: Hex;
};

export type LaunchResult<Value, Code extends string> =
  | (Value & { readonly error?: undefined })
  | ({ readonly [Key in keyof Value]?: undefined } & { readonly error: LaunchError<Code> });

export type LaunchSimulation = {
  readonly request: PreparedLaunch;
  readonly gas: bigint;
};

export type ConfirmedLaunch = {
  readonly txHash: Hex;
  /** Addresses and page URLs use the same event order. */
  readonly addresses: readonly Address[];
  readonly pages: readonly string[];
  /**
   * `true`: the caller sent the reviewed call to the launch contract, with the tag.
   * `false`: a smart wallet or a delegated account ran the launch through its own contract. The
   * events prove the launch, but the SDK did not check the call bytes, the value or the tag. The tag
   * is then inside the wrapped call, not at the end of the transaction data.
   */
  readonly direct: boolean;
};

export type LaunchSubmission = {
  readonly txHash: Hex;
  readonly request: LaunchSnapshot;
  readonly expectedTokens: readonly Address[];
  waitForTransaction(): Promise<LaunchResult<ConfirmedLaunch, ConfirmationError>>;
};
