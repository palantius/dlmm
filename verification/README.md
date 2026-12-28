# Formal verification (in progress)

The math behind Palantius's pools is being formally verified with **Aristotle**, the formal verification AI
from Harmonic ([@HarmonicMath](https://x.com/HarmonicMath)). This folder holds the Rust reference, the recorded
vectors and the property list.

Aristotle verifies C, Rust and Verilog. It does not verify Solidity, and Palantius's contracts are a
Solidity fork of Liquidity Book v2.2. So the integration works like this:

1. **Rust reference.** [`palantius-math`](palantius-math) is a line-by-line Rust port of the pure bin math
   in `contracts/src/libraries`:
   - `PriceHelper`: `getBase`, `getExponent`, `getPriceFromId`, `getIdFromPrice`
   - `Uint128x128Math`: `log2`, `pow`
   - `Uint256x256Math`: `mulDiv*`, `mulShift*`, `shiftDiv*`
   - `FeeHelper`: all four fee functions and the `MAX_FEE` and protocol-share checks
   - `PairParameterHelper.getTotalFee`
   - `BinHelper`: `getLiquidity`, `getAmountOutOfBin`, `getAmounts`

   The port keeps the same integer widths, rounding direction and revert conditions. The crate has no
   dependencies (its own `U256`/`I256`), is `no_std`, uses no `unsafe`, and runs with overflow checks
   on in every profile.
2. **Differential vectors.** [`contracts/script/verification/Vectors.s.sol`](../contracts/script/verification/Vectors.s.sol)
   calls the real Solidity libraries and records each call's inputs and output, or its revert, as one
   line of [`palantius-math/vectors/vectors.jsonl`](palantius-math/vectors/vectors.jsonl). It records
   8,454 vectors. They cover all bin steps 1-200, the edges of each valid id range, out-of-range ids,
   and every revert path the vectors reach. The Rust must reproduce each line bit for bit, including
   which error a reverting call raises. Today it does: 8,454 of 8,454.
3. **Proofs.** Aristotle proves the properties in [`PROPERTIES.md`](PROPERTIES.md) about the Rust crate.

**Scope, plainly.** A proof covers the Rust reference implementation, which matches the Solidity on
8,454 recorded vectors. The vectors show the two agree on those inputs; they do not prove the two agree
on every input. This is not a proof of the deployed contracts. Two Aristotle runs are in (see Results):
12 of the 15 properties are proved, and P8, P14 and P15 are *Planned*.

## Run the vector check

```sh
# 1. (optional) regenerate the vectors from the Solidity libraries. The inputs are deterministic,
#    so the file comes out byte-identical.
cd contracts
forge script script/verification/Vectors.s.sol --tc Vectors

# 2. check the Rust reference against them, and run the sampled property tests
cd ../verification
cargo test --release
```

`cargo test` prints one line per function, for example `getPriceFromId 3225/3225`, and fails on any
mismatch.

To evaluate P3, P4 and P6 on every bin step from 1 to 200 and every id in range (9,404,874 pairs,
about a minute):

```sh
cargo run --release --example scan -- $(seq 1 200)
```

This exhaustive evaluation is evidence about the Rust code. It is not a formal proof.

## Results

| Run | Date (UTC) | Properties | Result |
|-----|------------|------------|--------|
| 1 | 13 Dec 2026, 03:32 to 05:56 | P9 to P13 (fees) | 5 of 5 proved |
| 2 | 13 Dec 2026, 06:54 to 08:29 | P1 to P7 (prices) | 7 of 7 proved |

Both runs were made on this Rust reference before it moved into this repository, under an earlier crate name. Their
raw output (Lean files) is not kept here, because it refers to the crate by that name. Statuses and assumptions are in
[`PROPERTIES.md`](PROPERTIES.md).
