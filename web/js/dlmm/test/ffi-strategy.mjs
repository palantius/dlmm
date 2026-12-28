#!/usr/bin/env node
/*
 * Prints buildDistribution() output ABI-encoded as (int256[] deltaIds, uint256[] distributionX, uint256[] distributionY)
 * for the forge fork tests (vm.ffi), so those tests deposit exactly what js/dlmm/strategy.js builds.
 *   node js/dlmm/test/ffi-strategy.mjs <spot|curve|bidask> <activeId> <binsLeft> <binsRight>
 */
import { buildDistribution } from '../strategy.js';
import { encodeParams } from '../calls.js';

const [strategy, activeId, binsLeft, binsRight] = process.argv.slice(2);
const d = buildDistribution({ strategy, activeId: Number(activeId), binsLeft: Number(binsLeft), binsRight: Number(binsRight) });
process.stdout.write(encodeParams(
  [{ type: 'int256[]' }, { type: 'uint256[]' }, { type: 'uint256[]' }],
  [d.deltaIds, d.distributionX, d.distributionY],
));
