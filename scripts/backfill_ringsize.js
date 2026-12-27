const mongoose = require('mongoose');
const lib = require('../lib/explorer');
const db = require('../lib/database');
const node = require('../lib/node');
const Tx = require('../models/tx');
const settings = require('../lib/settings');
const lockName = 'ringsize';
// number of blocks to process between database writes
const blocksPerBatch = 500;
// stop after this many lookups in a row have failed since the wallet is most likely offline
const maxFailuresInARow = 25;
const client = new node.Client(settings.wallet);
let lockCreated = false;
let stopScript = false;

// finish the current batch before stopping
['SIGINT', 'SIGTERM'].forEach((signal) => {
  process.on(signal, () => {
    console.log(`Stopping after the current batch.. ${settings.localization.please_wait}..`);
    stopScript = true;
  });
});

// displays usage and exits
function usage() {
  console.log('Usage: /path/to/node scripts/backfill_ringsize.js [start block] [end block] [check]');
  console.log('');
  console.log('Looks up the ring size of every saved transaction that has a ring size of 0 and');
  console.log('updates the ones where the wallet reports a different value.');
  console.log('');
  console.log('start block  First block to process (default: 0)');
  console.log('end block    Last block to process (default: last saved block)');
  console.log('check        Report what would be updated without changing the database');
  console.log('');
  process.exit(100);
}

// exit function used to cleanup before finishing script
async function exit(exitCode) {
  await mongoose.disconnect();

  // only remove the lock if it was created in this session
  if (lockCreated && lib.remove_lock(lockName) != true)
    exitCode = 1;

  process.exit(exitCode);
}

// get the raw transaction from the wallet, or null if it could not be found
function get_raw_tx(txid) {
  return new Promise((resolve) => {
    if (settings.api_cmds.use_rpc) {
      // split the cmd the same way as the explorer does, since it may include additional parameters
      const cmd = settings.api_cmds.getrawtransaction.trim().split(/\s+/);

      // the wallet is called directly instead of using lib.get_rawtransaction because the rpc client can report
      // the same connection error twice, which a promise ignores but the shared rpc queue does not
      client.cmd([{ method: cmd[0], params: [txid, 1].concat(cmd.slice(1)) }], (err, tx) => {
        if (err)
          console.log(`${txid}: ${err.message || err.code || err}`);

        resolve(err ? null : tx);
      });
    } else
      lib.get_rawtransaction(txid, resolve);
  });
}

async function backfill(startBlock, endBlock, checkOnly) {
  const concurrency = Math.max(1, parseInt(settings.api_cmds.rpc_concurrent_tasks) || 1);
  const startTime = Date.now();
  let totals = { checked: 0, updated: 0, failed: 0 };
  let failuresInARow = 0;

  for (let height = startBlock; height <= endBlock; height += blocksPerBatch) {
    const lastHeight = Math.min(height + blocksPerBatch - 1, endBlock);

    // find txes with a missing or zero ring size
    const txes = await Tx.find({ blockindex: { $gte: height, $lte: lastHeight }, ringsize: { $not: { $gt: 0 } } }, { txid: 1, _id: 0 }).lean().exec();
    let updates = [];
    let next = 0;

    // look up the ring sizes using the same number of simultaneous rpc cmds as the explorer
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (next < txes.length && failuresInARow < maxFailuresInARow) {
        const txid = txes[next++].txid;
        const tx = await get_raw_tx(txid);

        if (tx == null || tx.txid !== txid) {
          totals.failed++;
          failuresInARow++;
          continue;
        }

        const ringsize = (tx.vin && tx.vin.length && tx.vin[0].ringsize) || 0;

        totals.checked++;
        failuresInARow = 0;

        // txes without a ring size, such as coinbase txes, are left as they are
        if (ringsize > 0)
          updates.push({ updateOne: { filter: { txid: txid }, update: { $set: { ringsize: ringsize } } } });
      }
    }));

    // only the ring size is changed, and txes that were removed in the meantime are not re-added
    if (updates.length > 0 && !checkOnly)
      await Tx.bulkWrite(updates, { ordered: false });

    totals.updated += updates.length;

    if (failuresInARow >= maxFailuresInARow) {
      console.log(`Error: ${maxFailuresInARow} lookups in a row have failed. Check that the wallet is running, then resume from block ${height}`);
      return { totals: totals, exitCode: 1 };
    }

    const secondsPerBlock = (Date.now() - startTime) / 1000 / (lastHeight - startBlock + 1);

    console.log(`Block ${lastHeight}/${endBlock}: ${totals.checked} checked, ${totals.updated} ${checkOnly ? 'need updating' : 'updated'}, ${totals.failed} failed (about ${Math.ceil(secondsPerBlock * (endBlock - lastHeight) / 60)} min left)`);

    if (stopScript && lastHeight < endBlock) {
      console.log(`Stopped early. Resume from block ${lastHeight + 1}`);
      return { totals: totals, exitCode: 1 };
    }
  }

  return { totals: totals, exitCode: 0 };
}

// check the script arguments
let args = process.argv.slice(2);
const checkOnly = args[args.length - 1] == 'check';

if (checkOnly)
  args.pop();

if (args.length > 2 || args.some((arg) => !/^\d+$/.test(arg)))
  usage();

// check if this script is already running
if (lib.is_locked([lockName]) == true)
  process.exit(2);

// create the lock before checking the rest of the locks to minimize problems with running scripts at the same time
lockCreated = lib.create_lock(lockName);

// this can run at the same time as the block sync, but not while the database is being backed up or replaced
if (!lockCreated || lib.is_locked(['backup', 'restore', 'delete']) == true)
  exit(2);
else {
  db.connect(null, async function() {
    try {
      const lastTx = await Tx.findOne({}, { blockindex: 1, _id: 0 }).sort({ blockindex: -1 }).lean().exec();
      const lastBlock = (lastTx == null ? -1 : lastTx.blockindex);
      const startBlock = (args[0] == null ? 0 : parseInt(args[0]));
      const endBlock = (args[1] == null ? lastBlock : Math.min(parseInt(args[1]), lastBlock));

      if (startBlock > endBlock) {
        console.log(`Nothing to do. Start block is ${startBlock} and end block is ${endBlock}`);
        await exit(1);
      }

      console.log(`${checkOnly ? 'Checking' : 'Updating'} ring sizes from block ${startBlock} to ${endBlock}.. ${settings.localization.please_wait}..`);

      const result = await backfill(startBlock, endBlock, checkOnly);

      console.log(`${result.exitCode == 0 ? 'Finished' : 'Not finished'}: ${result.totals.checked} checked, ${result.totals.updated} ${checkOnly ? 'need updating' : 'updated'}, ${result.totals.failed} failed`);
      await exit(result.exitCode);
    } catch(err) {
      console.log(err);
      await exit(1);
    }
  });
}
