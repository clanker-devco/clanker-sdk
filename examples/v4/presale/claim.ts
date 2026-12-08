import { createPublicClient, createWalletClient, http, isHex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import {
  claimTokens,
  getAmountAvailableToClaim,
  getPresale,
  getPresaleBuys,
  getWithdrawFromPresaleTransaction,
  PresaleStatus,
} from '../../../src/v4/extensions/presale.js';
import { Clanker } from '../../../src/v4/index.js';

/**
 * Claim Presale Example
 *
 * This example demonstrates how to claim rewards after a presale has ended:
 * - If it deployed its token: Claim your tokens (after lockup period)
 * - If failed: Withdraw your whole contribution
 *
 * Clanker v4 is closed to new launches, so only presales that deployed before v4 closed have
 * tokens to claim. Three days after its end time, end.ts marks an undeployed presale failed.
 */

const CHAIN = base;
const PRIVATE_KEY = process.env.PRIVATE_KEY;
if (!PRIVATE_KEY || !isHex(PRIVATE_KEY)) throw new Error('Missing PRIVATE_KEY env var');

const account = privateKeyToAccount(PRIVATE_KEY);

const publicClient = createPublicClient({
  chain: CHAIN,
  transport: http(),
}) as PublicClient;
const wallet = createWalletClient({ account, chain: CHAIN, transport: http() });

const clanker = new Clanker({ publicClient, wallet });

// Configuration
const PRESALE_ID = 9n; // Replace with your actual presale ID
const RECIPIENT_ADDRESS = account.address; // Address to receive tokens/ETH

async function claimPresaleExample() {
  console.log('🎁 Claiming Presale Rewards\n');

  try {
    // Check presale status
    console.log(`Fetching status for presale ${PRESALE_ID}...`);
    const presaleData = await getPresale({ clanker, presaleId: PRESALE_ID });

    console.log('\n=== Presale Status ===');
    console.log(`Status: ${getStatusText(presaleData.status)}`);

    if (
      presaleData.status === PresaleStatus.NotCreated ||
      presaleData.status === PresaleStatus.Active ||
      presaleData.status === PresaleStatus.SuccessfulMinimumHit ||
      presaleData.status === PresaleStatus.SuccessfulMaximumHit
    ) {
      console.log(
        '⚠️  Presale is not ready for claiming yet. Wait for it to be finalized (Claimable status).'
      );
      return;
    }

    if (presaleData.status === PresaleStatus.Claimable) {
      // Successful presale - claim tokens
      console.log('\n🎉 Presale was successful! Claiming tokens...');

      // Check available amount
      const availableAmount = await getAmountAvailableToClaim({
        clanker,
        presaleId: PRESALE_ID,
        user: account.address,
      });

      console.log(`Available to claim: ${(Number(availableAmount) / 1e18).toFixed(4)} tokens`);

      if (availableAmount === 0n) {
        console.log('⚠️  No tokens available to claim yet. This could be due to:');
        console.log('   - Lockup period not passed');
        console.log('   - Already claimed all vested tokens');
        console.log('   - No contribution made to presale');
        return;
      }

      console.log('\n📝 Claiming tokens...');
      const { txHash, error } = await claimTokens({
        clanker,
        presaleId: PRESALE_ID,
      });

      if (error) throw error;

      console.log(`✅ Tokens claimed successfully!`);
      console.log(`Transaction: ${CHAIN.blockExplorers.default.url}/tx/${txHash}`);
      console.log(`\n💡 Check your wallet for the tokens at: ${presaleData.deployedToken}`);
    } else if (presaleData.status === PresaleStatus.Failed) {
      // Failed presale - withdraw the whole contribution (claimEth is for the presale owner)
      const contribution = await getPresaleBuys({
        clanker,
        presaleId: PRESALE_ID,
        user: account.address,
      });
      if (contribution === 0n) {
        console.log('\n❌ Presale failed, and you have no ETH left in it.');
        return;
      }

      console.log('\n❌ Presale failed. Withdrawing your ETH...');
      const tx = getWithdrawFromPresaleTransaction({
        presaleId: PRESALE_ID,
        amount: contribution,
        recipient: RECIPIENT_ADDRESS,
        chainId: CHAIN.id,
      });
      const txHash = await wallet.writeContract({
        address: tx.address,
        abi: tx.abi,
        functionName: tx.functionName,
        args: tx.args,
      });

      console.log(`✅ ETH withdrawn successfully!`);
      console.log(`Transaction: ${CHAIN.blockExplorers.default.url}/tx/${txHash}`);
      console.log(`\n💡 Your ETH has been refunded to: ${RECIPIENT_ADDRESS}`);
    }
  } catch (error) {
    console.error('❌ Error claiming from presale:', error);
    throw error;
  }
}

function getStatusText(status: number): string {
  switch (status) {
    case PresaleStatus.NotCreated:
      return 'Not Created ⚪';
    case PresaleStatus.Active:
      return 'Active 🟢';
    case PresaleStatus.SuccessfulMinimumHit:
      return 'Min Goal Hit ⏳';
    case PresaleStatus.SuccessfulMaximumHit:
      return 'Max Goal Hit ⏳';
    case PresaleStatus.Failed:
      return 'Failed ❌';
    case PresaleStatus.Claimable:
      return 'Claimable ✅';
    default:
      return 'Unknown';
  }
}

// Run the example
claimPresaleExample().catch(console.error);
