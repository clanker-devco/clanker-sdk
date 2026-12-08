import {
  createPublicClient,
  createWalletClient,
  http,
  isHex,
  type PublicClient,
  zeroHash,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { endPresale, getPresale, PresaleStatus } from '../../../src/v4/extensions/presale.js';
import { Clanker } from '../../../src/v4/index.js';

/**
 * End Presale Example
 *
 * Clanker v4 is closed to new launches. Existing v4 tokens keep trading and claiming fees.
 *
 * `endPresale` deploys the token through the v4 factory, so any call that would deploy now
 * reverts with `Deprecated()`. Three days after the presale's end time, `endPresale` marks
 * the presale failed instead of deploying. Anyone can call it, with any salt. Buyers then
 * get their ETH back with withdraw.ts.
 *
 * A presale that missed its minimum goal is failed at its end time, so its buyers can
 * withdraw without this call.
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
const PRESALE_ID = 1n; // Replace with your actual presale ID
// DEPLOYMENT_BAD_BUFFER of the presale contract: 3 days after the end time
const DEPLOYMENT_BAD_BUFFER = 3n * 24n * 60n * 60n;

async function endPresaleExample() {
  console.log(`Fetching presale ${PRESALE_ID}...`);
  const presaleData = await getPresale({ clanker, presaleId: PRESALE_ID });

  if (
    presaleData.status === PresaleStatus.Claimable ||
    presaleData.status === PresaleStatus.Failed
  ) {
    console.log('This presale has already ended. Use claim.ts or withdraw.ts.');
    return;
  }

  const now = BigInt(Math.floor(Date.now() / 1000));
  const refundOpens = presaleData.endTime + DEPLOYMENT_BAD_BUFFER;
  if (now <= refundOpens) {
    console.log('Clanker v4 is closed to new launches, so this presale cannot deploy its token.');
    console.log(`endPresale marks it failed after ${new Date(Number(refundOpens) * 1000)}.`);
    console.log('Before then, buyers can withdraw only while the presale is active.');
    return;
  }

  if (presaleData.ethRaised < presaleData.minEthGoal) {
    console.log('The presale missed its minimum goal, so it is already failed.');
    console.log('Buyers can withdraw with withdraw.ts.');
    return;
  }

  console.log('Marking the presale failed...');
  const { txHash, error } = await endPresale({
    clanker,
    presaleId: PRESALE_ID,
    salt: zeroHash, // The salt is ignored: this call does not deploy
  });
  if (error) throw error;

  console.log(`Transaction: ${CHAIN.blockExplorers.default.url}/tx/${txHash}`);
  console.log('Buyers can now withdraw their ETH with withdraw.ts.');
}

endPresaleExample().catch(console.error);
