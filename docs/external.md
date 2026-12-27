# External launches: `clanker-sdk/external`

Launch tokens of a partner launchpad through Clanker, on Base and Base Sepolia. The SDK adds the Clanker attribution tag to your launch call, simulates it, sends it from the user's wallet and confirms the launch event.

Your launch contract must be registered with Clanker before its tokens get a page on clanker.world.

```sh
npm install clanker-sdk viem
```

## Write an adapter

The adapter is the only launchpad code that the SDK needs. It never signs, sends or adds the tag.

```ts
import type { ExternalLaunchAdapter } from 'clanker-sdk/external';

export const adapter: ExternalLaunchAdapter<LaunchForm> = {
  // The same form, caller and chain must give the same call: pick the salt once per launch.
  async buildLaunch(form, { caller, chainId, publicClient }) {
    return { to, data, value, expectedTokens: [predictedToken] };
  },
  // Read the tokens from your launch event, and check the creator against `caller`.
  // Do not use the transaction sender: a smart wallet launches through another contract.
  parseLaunchReceipt(receipt, { caller, to }) {
    return [launchedToken];
  },
};
```

The launch contract must accept extra bytes after the call. The launch contract and each new token must emit an event in the launch transaction.

## Launch

```ts
import { ExternalClanker } from 'clanker-sdk/external';

const clanker = new ExternalClanker({
  chainId: 8453,
  publicClient,
  wallet,
  adapter,
  allowedTargets: [LAUNCH_CONTRACT],
});

const prepared = await clanker.getDeployTransaction(form); // throws on an error
const sent = await clanker.deploy(prepared);
if (sent.error) throw sent.error;

save(sent.txHash, sent.request); // before you wait: a page reload can then continue

const launch = await sent.waitForTransaction();
if (launch.error) throw launch.error;
console.log(launch.addresses, launch.pages);
```

- `deploySimulate(prepared)` runs the same call without a send and returns the gas.
- `waitForTransaction(hash, savedRequest)` confirms a launch after a page reload. In JSON, save `value` as a decimal string and restore it with `BigInt`.
- When a confirmation fails and `error.minedHash` is set, save that hash in place of the first one. A wallet speed-up changes the hash, and the first one can disappear.
- To sign with your own code, pass `caller` in place of `wallet`:
  1. Call `deploySimulate(prepared)` and stop on an error. The preparation does not check the launch contract, and a call to an address without code keeps the ETH.
  2. Save the prepared launch, then check that the wallet has the account `caller` and the chain `chainId`.
  3. Send `to`, `data` and `value` without a change, then call `waitForTransaction(hash, prepared)`.
- `builderCodes: ['bc_...']` adds your own Base builder codes to the tag.
- `launch.direct` is `false` when a smart wallet ran the launch through its own contract. The events prove the launch, but the SDK did not check the call bytes, the value or the tag.

## Errors

Read the code in `error.data.rawName` and the text for the user in `error.data.label`.

| Code | What to do |
| --- | --- |
| `InvalidInput`, `InvalidCall`, `TargetNotAllowed`, `ChainMismatch`, `AccountMismatch`, `WalletRequired`, `NetworkError`, `SimulationFailed` | This attempt sent nothing. Fix the cause and prepare the launch again. |
| `UserRejected`, `SendUncertain`, `InvalidPreparation`, `LaunchFailed` | An attempt can be on the network. Tell the user to check the wallet, then retry with the same salt. |
| `AlreadyLaunched` | The predicted token exists, so an earlier attempt can be the launch. Do not change the salt to force another one. |
| `ReceiptUnavailable`, `LaunchUnconfirmed` | Do not launch again. Keep the hash and check the same transaction again. |

A prepared launch works once. Keep the launch button off while `deploy` and `waitForTransaction` run, and keep the same salt until the launch is confirmed, so that a retry cannot make a second token.
