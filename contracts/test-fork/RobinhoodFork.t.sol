// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

import {LBPair} from "src/LBPair.sol";
import {LBQuoter} from "src/LBQuoter.sol";
import {ILBPair} from "src/interfaces/ILBPair.sol";
import {ILBRouter} from "src/interfaces/ILBRouter.sol";
import {PriceHelper} from "src/libraries/PriceHelper.sol";
import {Uint256x256Math} from "src/libraries/math/Uint256x256Math.sol";
import {PalantiusLens} from "src/PalantiusLens.sol";
import {PalantiusDeploy} from "script/PalantiusDeploy.sol";
import {PalantiusPresets} from "script/PalantiusPresets.sol";

interface IUniswapV3FactoryLike {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address);
}

interface IUniswapV3PoolLike {
    function slot0() external view returns (uint160 sqrtPriceX96, int24, uint16, uint16, uint16, uint8, bool);
    function token0() external view returns (address);
    function token1() external view returns (address);
    function liquidity() external view returns (uint128);
}

/// @dev forge's EVM-version cheatcodes (forge >= 1.0); the pinned forge-std's Vm interface predates them.
interface IVmEvmVersion {
    function setEvmVersion(string calldata evm) external;
    function getEvmVersion() external view returns (string memory);
}

/**
 * Robinhood Chain fork tests: the launch sequence (PalantiusDeploy, the same code the launch script broadcasts) on a
 * fork of Robinhood Chain, then real pools on real tokens: Robinhood stock tokens (TSLA, NVDA, SPCX; 18 dp beacon
 * proxies) against USDG (6 dp) at the price their Uniswap v3 pools show, liquidity in all three strategies built by
 * js/dlmm/strategy.js (web/js/dlmm, through vm.ffi), swaps both ways exact in and exact out, LP fees and the 5% protocol share,
 * protocol fee collection, full withdrawal, and the native ETH paths of the router (WETH/USDG).
 *
 *   FOUNDRY_PROFILE=fork RH_RPC_URL=http://127.0.0.1:8671 FORK_BLOCK=<head - 20> forge test
 *
 * The contracts are compiled for LB's own target (paris), but the tests execute at prague: the stock token proxies
 * and implementations use PUSH0, which a paris EVM refuses. Robinhood Chain itself runs prague (it has EIP-7702).
 */
contract RobinhoodForkTest is Test {
    using Uint256x256Math for uint256;

    address constant DEPLOYER = 0x28068d0fFBa2b3FccADa89Cd9a7b4661E6E72bFA;
    address constant WETH = PalantiusDeploy.WETH;
    address constant USDG = PalantiusDeploy.USDG;
    address constant TSLA = 0x322F0929c4625eD5bAd873c95208D54E1c003b2d;
    address constant NVDA = 0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC;
    address constant SPCX = 0x4a0E65A3EcceC6dBe60AE065F2e7bb85Fae35eEa;

    // Uniswap v3 on Robinhood Chain gives the reference prices (slot0). Stock pools are looked up in the factory
    // (the fee tier with the most in-range liquidity); the WETH/USDG 0.01% pool is the chain's deepest USDG pool and
    // also the USDG holder these tests borrow from (see _setBalance).
    IUniswapV3FactoryLike constant V3_FACTORY = IUniswapV3FactoryLike(0x1f7d7550B1b028f7571E69A784071F0205FD2EfA);
    address constant POOL_WETH_USDG = 0x52e65B17fB6E5BA00Ed806f37Afcd2DaA50271Ca;
    address constant USDG_HOLDER = POOL_WETH_USDG;

    uint24 constant BINS = 10; // bins each side of the active bin per deposit

    PalantiusDeploy.Deployment internal d;
    ILBRouter internal router;
    LBQuoter internal quoter;
    PalantiusLens internal lens;

    address internal creator = makeAddr("creator");
    address internal trader = makeAddr("trader");
    address[3] internal lps;
    string[3] internal strategies = ["spot", "curve", "bidask"];

    struct Fees {
        uint256 x;
        uint256 y;
    }

    struct Burn {
        uint256[] ids;
        uint256[] amounts;
        uint256 x; // what the burn returns, as the lens predicts it
        uint256 y;
    }

    function setUp() public {
        string memory rpc = vm.envOr("RH_RPC_URL", string("https://rpc.mainnet.chain.robinhood.com"));
        uint256 blk = vm.envOr("FORK_BLOCK", uint256(0));
        if (blk == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, blk);
        require(block.chainid == PalantiusDeploy.CHAIN_ID, "the fork is not Robinhood Chain");
        IVmEvmVersion(address(vm)).setEvmVersion("prague");

        vm.startPrank(DEPLOYER);
        d = PalantiusDeploy.deploy(DEPLOYER);
        vm.stopPrank();
        PalantiusDeploy.check(d, DEPLOYER);

        router = ILBRouter(address(d.router));
        quoter = d.quoter;
        lens = d.lens;
        lps = [makeAddr("lp-spot"), makeAddr("lp-curve"), makeAddr("lp-bidask")];
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Tests
    // ---------------------------------------------------------------------------------------------------------------

    function test_LaunchState() public view {
        assertEq(IVmEvmVersion(address(vm)).getEvmVersion(), "prague");
        assertEq(d.factory.owner(), DEPLOYER);
        assertEq(d.factory.getFeeRecipient(), DEPLOYER);
        assertEq(d.factory.getOpenBinSteps().length, 12);
        PalantiusLens.Preset[] memory presets = lens.getPresets();
        assertEq(presets.length, 12);
        for (uint256 i; i < presets.length; ++i) {
            assertTrue(presets[i].isOpen);
            assertEq(presets[i].protocolShare, 500);
            assertLe(presets[i].maxFee, 0.1e18, "max fee within LB's 10% cap");
            console2.log("bin step %s: base fee %s, max fee %s (1e18 = 100%)", presets[i].binStep, presets[i].baseFee, presets[i].maxFee);
        }
        PalantiusLens.Token[] memory quotes = lens.getQuoteAssets();
        assertEq(quotes.length, 2);
        assertEq(quotes[0].token, WETH);
        assertEq(quotes[0].symbol, "WETH");
        assertEq(quotes[0].decimals, 18);
        assertEq(quotes[1].token, USDG);
        assertEq(quotes[1].symbol, "USDG");
        assertEq(quotes[1].decimals, 6);
        assertEq(address(d.router.getWNATIVE()), WETH);
    }

    function test_TokenTransfersAreExact() public {
        _checkExactTransfers(TSLA, 7 * 1e18);
        _checkExactTransfers(NVDA, 7 * 1e18);
        _checkExactTransfers(SPCX, 7 * 1e18);
        _checkExactTransfers(WETH, 7 * 1e18);
        _checkExactTransfers(USDG, 7 * 1e6);
    }

    function test_StockTsla_AllStrategies_Swaps_Fees_Withdraw() public {
        uint256 p = _refPrice128(_deepestPool(TSLA), TSLA, 50, 5_000, 350);
        _fullCycle(TSLA, 25, p);
    }

    /// @dev NVDA sorts above USDG, so its Uniswap v3 pool quotes the inverse price (token0 = USDG)
    function test_StockNvda_AllStrategies_Swaps_Fees_Withdraw() public {
        uint256 p = _refPrice128(_deepestPool(NVDA), NVDA, 20, 2_000, 130);
        _fullCycle(NVDA, 10, p);
    }

    function test_NativeEth_AddSwapRemove_MultiHop() public {
        assertEq(V3_FACTORY.getPool(WETH, USDG, 100), POOL_WETH_USDG, "the 0.01% WETH/USDG pool");
        uint256 p = _refPrice128(POOL_WETH_USDG, WETH, 300, 20_000, 1_450);
        uint16 binStep = 10;
        uint24 id0 = PriceHelper.getIdFromPrice(p, binStep);
        vm.prank(creator);
        ILBPair pair = router.createLBPair(IERC20(WETH), IERC20(USDG), id0, binStep);
        _nativeAdd(pair, lps[0], id0);
        _nativeSwaps(pair, binStep);
        _twoHop(pair, binStep);
        _nativeRemove(pair, lps[0], id0, binStep);
    }

    /// @dev addLiquidityNATIVE with native ETH as token X (WETH/USDG)
    function _nativeAdd(ILBPair pair, address lp, uint24 id0) internal {
        uint256 amountX = 5 ether;
        uint256 amountY = amountX.mulShiftRoundDown(pair.getPriceFromId(id0), 128);
        vm.deal(lp, amountX + 1 ether);
        _setBalance(USDG, lp, amountY);
        (int256[] memory deltaIds, uint256[] memory dx, uint256[] memory dy) = _strategy("spot", id0, BINS, BINS);
        ILBRouter.LiquidityParameters memory params = _params(pair, lp, amountX, amountY, deltaIds, dx, dy);
        vm.startPrank(lp);
        IERC20(USDG).approve(address(router), amountY);
        uint256 nativeBefore = lp.balance;
        (uint256 xAdded, uint256 yAdded,,,,) = router.addLiquidityNATIVE{value: amountX}(params);
        vm.stopPrank();
        assertEq(nativeBefore - lp.balance, xAdded, "native spent == X added (rest refunded)");
        assertApproxEqRel(xAdded, amountX, 0.001e18);
        assertApproxEqRel(yAdded, amountY, 0.001e18);
        assertEq(IERC20(WETH).balanceOf(address(router)), 0, "router keeps no WETH");
        assertEq(address(router).balance, 0, "router keeps no ETH");
        console2.log("WETH/USDG active id %s, native add: %s wei ETH, %s USDG raw", id0, xAdded, yAdded);
    }

    function _nativeSwaps(ILBPair pair, uint16 binStep) internal {
        // swapExactNATIVEForTokens
        ILBRouter.Path memory ethToUsdg = _path(WETH, USDG, binStep);
        vm.deal(trader, 10 ether);
        (, uint128 q,) = router.getSwapOut(pair, 1 ether, true);
        vm.prank(trader);
        uint256 out = router.swapExactNATIVEForTokens{value: 1 ether}(q, ethToUsdg, trader, block.timestamp);
        assertEq(out, q);
        assertEq(IERC20(USDG).balanceOf(trader), q);

        // swapExactTokensForNATIVE
        ILBRouter.Path memory usdgToEth = _path(USDG, WETH, binStep);
        uint128 usdgIn = uint128(q / 2);
        (, uint128 qn,) = router.getSwapOut(pair, usdgIn, false);
        uint256 nb = trader.balance;
        vm.startPrank(trader);
        IERC20(USDG).approve(address(router), type(uint256).max);
        out = router.swapExactTokensForNATIVE(usdgIn, qn, usdgToEth, payable(trader), block.timestamp);
        vm.stopPrank();
        assertEq(out, qn);
        assertEq(trader.balance - nb, qn, "native received");

        // swapNATIVEForExactTokens (excess native refunded)
        uint128 wantUsdg = 20e6;
        (uint128 needEth,,) = router.getSwapIn(pair, wantUsdg, true);
        nb = trader.balance;
        uint256 ub = IERC20(USDG).balanceOf(trader);
        vm.prank(trader);
        uint256[] memory ins =
            router.swapNATIVEForExactTokens{value: needEth + 0.5 ether}(wantUsdg, ethToUsdg, trader, block.timestamp);
        assertEq(ins[0], needEth);
        assertEq(nb - trader.balance, needEth, "only the quoted native spent");
        assertGe(IERC20(USDG).balanceOf(trader) - ub, wantUsdg);
        assertApproxEqRel(IERC20(USDG).balanceOf(trader) - ub, wantUsdg, 1e12);

        // swapTokensForExactNATIVE
        (uint128 needUsdg,,) = router.getSwapIn(pair, 0.1 ether, false);
        nb = trader.balance;
        vm.prank(trader);
        ins = router.swapTokensForExactNATIVE(0.1 ether, needUsdg, usdgToEth, payable(trader), block.timestamp);
        assertEq(ins[0], needUsdg);
        // exact out delivers at least the amount asked (LB rounds the input up, so a hair more can come out)
        assertGe(trader.balance - nb, 0.1 ether);
        assertApproxEqRel(trader.balance - nb, 0.1 ether, 1e12);
        assertEq(address(router).balance, 0, "router keeps no ETH");
    }

    /// @dev ETH -> USDG -> SPCX through a second pair, matched against the quoter
    function _twoHop(ILBPair pair, uint16 binStep) internal {
        uint16 bsS = 20;
        uint256 pS = _refPrice128(_deepestPool(SPCX), SPCX, 10, 5_000, 145);
        uint24 idS = PriceHelper.getIdFromPrice(pS, bsS);
        vm.prank(creator);
        ILBPair pairS = router.createLBPair(IERC20(SPCX), IERC20(USDG), idS, bsS);
        _deposit(pairS, lps[1], "curve", 20e18, uint256(20e18).mulShiftRoundDown(pairS.getPriceFromId(idS), 128));
        address[] memory route = new address[](3);
        (route[0], route[1], route[2]) = (WETH, USDG, SPCX);
        LBQuoter.Quote memory quote = quoter.findBestPathFromAmountIn(route, 0.25 ether);
        assertEq(quote.pairs[0], address(pair));
        assertEq(quote.pairs[1], address(pairS));
        ILBRouter.Path memory twoHop;
        twoHop.pairBinSteps = new uint256[](2);
        twoHop.versions = new ILBRouter.Version[](2);
        twoHop.tokenPath = new IERC20[](3);
        (twoHop.pairBinSteps[0], twoHop.pairBinSteps[1]) = (binStep, bsS);
        (twoHop.versions[0], twoHop.versions[1]) = (ILBRouter.Version.V2_2, ILBRouter.Version.V2_2);
        (twoHop.tokenPath[0], twoHop.tokenPath[1], twoHop.tokenPath[2]) = (IERC20(WETH), IERC20(USDG), IERC20(SPCX));
        vm.deal(trader, 0.25 ether);
        vm.prank(trader);
        uint256 out = router.swapExactNATIVEForTokens{value: 0.25 ether}(quote.amounts[2], twoHop, trader, block.timestamp);
        assertEq(out, quote.amounts[2], "two-hop output matches the quoter");
        assertEq(IERC20(SPCX).balanceOf(trader), out);
        console2.log("two-hop: 0.25 ETH -> %s USDG raw -> %s SPCX raw", quote.amounts[1], out);
    }

    /// @dev removeLiquidityNATIVE: everything back to the LP, X as native ETH
    function _nativeRemove(ILBPair pair, address lp, uint24 id0, uint16 binStep) internal {
        Burn memory b = _burnList(lens.getUserBins(address(pair), lp, id0 - BINS, id0 + BINS));
        uint256 nb = lp.balance;
        uint256 ub = IERC20(USDG).balanceOf(lp);
        vm.startPrank(lp);
        LBPair(address(pair)).approveForAll(address(router), true);
        (uint256 amountToken, uint256 amountNative) =
            router.removeLiquidityNATIVE(IERC20(USDG), binStep, b.y, b.x, b.ids, b.amounts, payable(lp), block.timestamp);
        vm.stopPrank();
        assertEq(amountNative, b.x);
        assertEq(amountToken, b.y);
        assertEq(lp.balance - nb, b.x, "native ETH back");
        assertEq(IERC20(USDG).balanceOf(lp) - ub, b.y);
        assertEq(lens.getUserBins(address(pair), lp, id0 - BINS, id0 + BINS).length, 0);
    }

    function test_Lens_PairsBinsUsersFees() public {
        uint256 p = _refPrice128(_deepestPool(TSLA), TSLA, 50, 5_000, 350);
        uint24 id0 = PriceHelper.getIdFromPrice(p, 25);
        vm.prank(creator);
        ILBPair pair = router.createLBPair(IERC20(TSLA), IERC20(USDG), id0, 25);
        uint256 amountY = uint256(10e18).mulShiftRoundDown(pair.getPriceFromId(id0), 128);
        _deposit(pair, lps[0], "spot", 10e18, amountY);
        _deposit(pair, lps[1], "bidask", 10e18, amountY);
        _lensPair(pair, id0);
        _lensBins(pair, id0);
        _lensUser(pair);
        _lensFees(pair, id0, amountY);
    }

    function _lensPair(ILBPair pair, uint24 id0) internal {
        (PalantiusLens.Pair[] memory pairs, uint256 total) = lens.getPairs(0, 50);
        assertEq(total, 1);
        assertEq(pairs.length, 1);
        PalantiusLens.Pair memory info = pairs[0];
        assertEq(info.pair, address(pair));
        assertEq(info.tokenX.symbol, "TSLA");
        assertEq(info.tokenX.decimals, 18);
        assertEq(info.tokenY.symbol, "USDG");
        assertEq(info.tokenY.decimals, 6);
        assertEq(info.binStep, 25);
        assertEq(info.activeId, id0);
        assertEq(info.activePrice128, pair.getPriceFromId(id0));
        (uint128 rx, uint128 ry) = pair.getReserves();
        assertEq(info.reserveX, rx);
        assertEq(info.reserveY, ry);
        assertEq(info.fees.baseFee, uint256(10_000) * 25 * 1e10);
        assertEq(info.fees.variableFee, 0);
        assertEq(info.fees.protocolShare, 500);
        assertEq(info.hooks, address(0));
        assertFalse(info.createdByOwner);
        (PalantiusLens.Pair[] memory none,) = lens.getPairs(1, 50);
        assertEq(none.length, 0, "past the end");
        assertEq(lens.getPairsOf(USDG, TSLA).length, 1);
        assertEq(lens.getPair(address(pair)).pair, address(pair));
        vm.expectRevert(abi.encodeWithSelector(PalantiusLens.PalantiusLens__NotAPalantiusPair.selector, USDG));
        lens.getPair(USDG);
    }

    function _lensBins(ILBPair pair, uint24 id0) internal {
        (uint24 active, PalantiusLens.Bin[] memory bins) = lens.getBinsAround(address(pair), 15, 15);
        assertEq(active, id0);
        assertEq(bins.length, 31);
        uint256 sumX;
        uint256 sumY;
        for (uint256 i; i < bins.length; ++i) {
            (uint128 bx, uint128 by) = pair.getBin(bins[i].id);
            assertEq(bins[i].reserveX, bx);
            assertEq(bins[i].reserveY, by);
            assertEq(bins[i].totalSupply, LBPair(address(pair)).totalSupply(bins[i].id));
            sumX += bx;
            sumY += by;
        }
        (uint128 rx, uint128 ry) = pair.getReserves();
        assertEq(sumX, rx);
        assertEq(sumY, ry);
        PalantiusLens.Bin[] memory nonEmpty = lens.getNonEmptyBins(address(pair), 0, type(uint24).max, 1001);
        assertEq(nonEmpty.length, 2 * BINS + 1);
        assertEq(nonEmpty[0].id, id0 - BINS);
        assertEq(nonEmpty[nonEmpty.length - 1].id, id0 + BINS);
        assertEq(lens.getNonEmptyBins(address(pair), id0 + 1, id0 + 3, 1001).length, 3);
        assertEq(lens.getNonEmptyBins(address(pair), id0 - BINS, id0 + BINS, 5).length, 5);
        assertEq(lens.getNonEmptyBins(address(pair), id0 + BINS + 1, id0 + BINS + 900, 1001).length, 0);
        vm.expectRevert(PalantiusLens.PalantiusLens__RangeTooLarge.selector);
        lens.getBins(address(pair), 0, 1001);
    }

    function _lensUser(ILBPair pair) internal view {
        (, PalantiusLens.UserBin[] memory mine) = lens.getUserBinsAround(address(pair), lps[0], 20, 20);
        assertEq(mine.length, 2 * BINS + 1);
        for (uint256 i; i < mine.length; ++i) {
            assertEq(mine[i].balance, LBPair(address(pair)).balanceOf(lps[0], mine[i].id));
            assertEq(mine[i].amountX, uint256(mine[i].reserveX) * mine[i].balance / mine[i].totalSupply);
        }
        (, mine) = lens.getUserBinsAround(address(pair), trader, 20, 20);
        assertEq(mine.length, 0);
    }

    /// @dev a swap across bins raises the variable fee; it decays away after the decay period
    function _lensFees(ILBPair pair, uint24 id0, uint256 amountY) internal {
        _setBalance(USDG, trader, amountY);
        vm.startPrank(trader);
        IERC20(USDG).approve(address(router), amountY);
        router.swapExactTokensForTokens(amountY / 2, 0, _path(USDG, TSLA, 25), trader, block.timestamp);
        vm.stopPrank();
        PalantiusLens.Pair memory after_ = lens.getPair(address(pair));
        assertGt(after_.activeId, id0);
        assertGt(after_.fees.volatilityAccumulator, 0);
        assertGt(after_.fees.variableFee, 0);
        assertEq(after_.fees.totalFee, after_.fees.baseFee + after_.fees.variableFee);
        // the lens's "fee now" is what the pair charges: a tiny swap's fee matches it
        (,, uint128 fee) = router.getSwapOut(pair, 1e6, false);
        assertApproxEqRel(uint256(fee) * 1e18 / 1e6, after_.fees.totalFee, 0.02e18);
        vm.warp(block.timestamp + 1_201);
        assertEq(lens.getPair(address(pair)).fees.variableFee, 0);
    }

    // ---------------------------------------------------------------------------------------------------------------
    // The full cycle on one stock
    // ---------------------------------------------------------------------------------------------------------------

    function _fullCycle(address tokenX, uint16 binStep, uint256 price128) internal {
        uint24 id0 = PriceHelper.getIdFromPrice(price128, binStep);
        vm.prank(creator); // not the owner: every preset is open
        ILBPair pair = router.createLBPair(IERC20(tokenX), IERC20(USDG), id0, binStep);
        assertEq(LBPair(address(pair)).name(), "Palantius DLMM Bins");
        assertEq(LBPair(address(pair)).symbol(), "PLTB");
        assertEq(pair.getActiveId(), id0);

        uint8 dX = IERC20Metadata(tokenX).decimals();
        uint256 amountX = 10 * 10 ** dX;
        uint256 amountY = amountX.mulShiftRoundDown(pair.getPriceFromId(id0), 128);
        console2.log("pair %s %s/USDG bin step %s", address(pair), IERC20Metadata(tokenX).symbol(), binStep);
        console2.log("  active id %s, deposit per LP: %s X raw, %s USDG raw", id0, amountX, amountY);

        for (uint256 i; i < 3; ++i) {
            _deposit(pair, lps[i], strategies[i], amountX, amountY);
        }
        _checkAccounting(pair);

        Fees memory swapFees = _swaps(pair, tokenX, binStep, dX, amountY);
        _checkAccounting(pair);
        _collect(pair, swapFees);
        _checkAccounting(pair);

        for (uint256 i; i < 3; ++i) {
            _withdrawAll(pair, lps[i], id0);
        }
        (uint128 rx, uint128 ry) = pair.getReserves();
        console2.log("  left in the pair after every LP withdrew (rounding dust): %s X, %s Y", rx, ry);
        assertLe(rx, 3 * (2 * BINS + 1));
        assertLe(ry, 3 * (2 * BINS + 1));
    }

    struct Dep {
        int256[] deltaIds;
        uint256[] dx;
        uint256[] dy;
        uint24 active;
        uint256 amountX;
        uint256 amountY;
    }

    function _deposit(ILBPair pair, address lp, string memory strategy, uint256 amountX, uint256 amountY) internal {
        Dep memory dep;
        dep.active = pair.getActiveId();
        dep.amountX = amountX;
        dep.amountY = amountY;
        (dep.deltaIds, dep.dx, dep.dy) = _strategy(strategy, dep.active, BINS, BINS);
        _checkStrategySums(dep.deltaIds, dep.dx, dep.dy);

        _setBalance(address(pair.getTokenX()), lp, amountX);
        _setBalance(address(pair.getTokenY()), lp, amountY);
        PalantiusLens.Bin[] memory before = lens.getBins(address(pair), dep.active - BINS, dep.active + BINS);
        ILBRouter.LiquidityParameters memory p = _params(pair, lp, amountX, amountY, dep.deltaIds, dep.dx, dep.dy);

        vm.startPrank(lp);
        pair.getTokenX().approve(address(router), amountX);
        pair.getTokenY().approve(address(router), amountY);
        uint256 g = gasleft();
        (,,,, uint256[] memory ids, uint256[] memory minted) = router.addLiquidity(p);
        g -= gasleft();
        vm.stopPrank();

        _checkDeposit(dep, before, lens.getBins(address(pair), dep.active - BINS, dep.active + BINS), ids, minted);
        console2.log("  %s: %s bins, addLiquidity gas %s", strategy, dep.deltaIds.length, g);
    }

    /// @dev Each bin received what strategy.js assigned it: amount * share / 1e18.
    function _checkDeposit(
        Dep memory dep,
        PalantiusLens.Bin[] memory before,
        PalantiusLens.Bin[] memory afterB,
        uint256[] memory ids,
        uint256[] memory minted
    ) internal pure {
        for (uint256 i; i < dep.deltaIds.length; ++i) {
            uint256 ex = dep.amountX * dep.dx[i] / 1e18;
            uint256 ey = dep.amountY * dep.dy[i] / 1e18;
            uint256 gotX = afterB[i].reserveX - before[i].reserveX;
            uint256 gotY = afterB[i].reserveY - before[i].reserveY;
            assertEq(ids[i], uint256(int256(uint256(dep.active)) + dep.deltaIds[i]));
            assertGt(minted[i], 0);
            if (dep.deltaIds[i] < 0) assertEq(gotX, 0, "no X below the active bin");
            if (dep.deltaIds[i] > 0) assertEq(gotY, 0, "no Y above the active bin");
            if (dep.deltaIds[i] == 0) {
                // the active bin may charge a composition fee (its protocol share leaves the bin)
                assertLe(gotX, ex);
                assertLe(gotY, ey);
                assertApproxEqRel(gotX, ex, 0.01e18);
                assertApproxEqRel(gotY, ey, 0.01e18);
            } else {
                assertApproxEqAbs(gotX, ex, 2, "X per bin follows strategy.js");
                assertApproxEqAbs(gotY, ey, 2, "Y per bin follows strategy.js");
            }
        }
    }

    /// @dev swap sizes follow the deposit (amountY = 10 tokens' worth of USDG per LP), so any stock price works
    function _swaps(ILBPair pair, address tokenX, uint16 binStep, uint8 dX, uint256 amountY)
        internal
        returns (Fees memory fees)
    {
        vm.startPrank(trader);
        IERC20(USDG).approve(address(router), type(uint256).max);
        IERC20(tokenX).approve(address(router), type(uint256).max);
        vm.stopPrank();

        fees.y += _swapInsideActiveBin(pair, tokenX, binStep);
        (uint128 pfx0, uint128 pfy0) = pair.getProtocolFees();
        fees.x += _swapXForYExactIn(pair, tokenX, binStep, uint128(3 * 10 ** dX));
        fees.y += _swapYForXExactOut(pair, tokenX, binStep, uint128(2 * 10 ** dX));
        fees.x += _swapXForYExactOut(pair, tokenX, binStep, uint128(amountY / 7)); // ~1.4 tokens' worth
        fees.y += _swapYForXExactIn(pair, tokenX, binStep, uint128(amountY * 3 / 7)); // ~4.3 tokens' worth

        // across bins LB rounds the protocol share down per bin: within a few wei of 5% of the fees
        (uint128 pfx1, uint128 pfy1) = pair.getProtocolFees();
        uint256 expX = fees.x * 500 / 10_000;
        assertLe(pfx1 - pfx0, expX);
        assertApproxEqAbs(pfx1 - pfx0, expX, 2 * BINS + 2, "protocol X ~ 5% of X fees");
        assertGt(pfy1, pfy0);
        console2.log("  swap fees: %s X raw, %s USDG raw", fees.x, fees.y);
        console2.log("  uncollected protocol fees: %s X raw, %s USDG raw", pfx1, pfy1);
    }

    struct InBin {
        uint24 active;
        uint256 price;
        uint128 bx;
        uint128 by;
        uint128 fee;
        uint128 pfy0;
    }

    /// @dev a small swap inside the active bin: the LPs' bin gains exactly the fee minus the 5% protocol share
    function _swapInsideActiveBin(ILBPair pair, address tokenX, uint16 binStep) internal returns (uint256) {
        InBin memory s;
        s.active = pair.getActiveId();
        s.price = pair.getPriceFromId(s.active);
        (s.bx, s.by) = pair.getBin(s.active);
        (, s.pfy0) = pair.getProtocolFees();
        uint128 amountIn = uint128(uint256(s.bx / 10).mulShiftRoundDown(s.price, 128));
        uint128 q;
        {
            uint128 left;
            (left, q, s.fee) = router.getSwapOut(pair, amountIn, false);
            assertEq(left, 0);
        }
        _setBalance(USDG, trader, amountIn);
        vm.prank(trader);
        assertEq(router.swapExactTokensForTokens(amountIn, q, _path(USDG, tokenX, binStep), trader, block.timestamp), q);
        _checkInBin(pair, s);
        return s.fee;
    }

    function _checkInBin(ILBPair pair, InBin memory s) internal view {
        assertEq(pair.getActiveId(), s.active, "stayed in the active bin");
        (, uint128 pfyAfter) = pair.getProtocolFees();
        uint256 pf = uint256(s.fee) * 500 / 10_000;
        assertEq(pfyAfter - s.pfy0, pf, "protocol share is 5% of the fee");
        (uint128 bx2, uint128 by2) = pair.getBin(s.active);
        uint256 grown =
            (uint256(bx2) * s.price + (uint256(by2) << 128)) - (uint256(s.bx) * s.price + (uint256(s.by) << 128));
        assertGe(grown, (uint256(s.fee) - pf) << 128, "LPs' bin grew by the LP fee");
        assertLe(grown, ((uint256(s.fee) - pf) << 128) + s.price, "and by no more than rounding");
        console2.log("  in-bin swap: fee %s USDG raw, protocol %s, LPs %s", s.fee, pf, s.fee - pf);
    }

    function _swapXForYExactIn(ILBPair pair, address tokenX, uint16 binStep, uint128 amountIn) internal returns (uint256) {
        (uint128 q, uint128 fee) = _quoteXForY(pair, tokenX, amountIn);
        _setBalance(tokenX, trader, amountIn);
        uint256 ub = IERC20(USDG).balanceOf(trader);
        uint24 a0 = pair.getActiveId();
        ILBRouter.Path memory path = _path(tokenX, USDG, binStep);
        vm.prank(trader);
        assertEq(router.swapExactTokensForTokens(amountIn, q, path, trader, block.timestamp), q);
        assertEq(IERC20(USDG).balanceOf(trader) - ub, q);
        assertLt(pair.getActiveId(), a0, "price moved down across bins");
        return fee;
    }

    /// @dev router.getSwapOut and the quoter agree on an X -> Y exact-in swap
    function _quoteXForY(ILBPair pair, address tokenX, uint128 amountIn) internal view returns (uint128 q, uint128 fee) {
        uint128 left;
        (left, q, fee) = router.getSwapOut(pair, amountIn, true);
        assertEq(left, 0);
        address[] memory route = new address[](2);
        (route[0], route[1]) = (tokenX, USDG);
        LBQuoter.Quote memory quote = quoter.findBestPathFromAmountIn(route, amountIn);
        assertEq(quote.amounts[1], q, "quoter == router quote");
        assertEq(quote.pairs[0], address(pair));
    }

    function _swapYForXExactOut(ILBPair pair, address tokenX, uint16 binStep, uint128 want) internal returns (uint256) {
        (uint128 need, uint128 outLeft, uint128 fee) = router.getSwapIn(pair, want, false);
        assertEq(outLeft, 0);
        address[] memory route = new address[](2);
        (route[0], route[1]) = (USDG, tokenX);
        assertEq(quoter.findBestPathFromAmountOut(route, want).amounts[0], need, "quoter == router (exact out)");
        _setBalance(USDG, trader, need);
        uint256 xb = IERC20(tokenX).balanceOf(trader);
        vm.prank(trader);
        uint256[] memory ins = router.swapTokensForExactTokens(want, need, _path(USDG, tokenX, binStep), trader, block.timestamp);
        assertEq(ins[0], need);
        assertEq(IERC20(USDG).balanceOf(trader), 0, "spent exactly the quote");
        // exact out delivers at least the amount asked (LB rounds the input up, so a hair more can come out)
        assertGe(IERC20(tokenX).balanceOf(trader) - xb, want);
        assertApproxEqRel(IERC20(tokenX).balanceOf(trader) - xb, want, 1e12);
        return fee;
    }

    function _swapXForYExactOut(ILBPair pair, address tokenX, uint16 binStep, uint128 want) internal returns (uint256) {
        (uint128 need, uint128 outLeft, uint128 fee) = router.getSwapIn(pair, want, true);
        assertEq(outLeft, 0);
        _setBalance(tokenX, trader, need);
        uint256 ub = IERC20(USDG).balanceOf(trader);
        vm.prank(trader);
        uint256[] memory ins = router.swapTokensForExactTokens(want, need, _path(tokenX, USDG, binStep), trader, block.timestamp);
        assertEq(ins[0], need);
        assertEq(IERC20(tokenX).balanceOf(trader), 0, "spent exactly the quote");
        assertGe(IERC20(USDG).balanceOf(trader) - ub, want);
        assertApproxEqRel(IERC20(USDG).balanceOf(trader) - ub, want, 1e12);
        return fee;
    }

    function _swapYForXExactIn(ILBPair pair, address tokenX, uint16 binStep, uint128 amountIn) internal returns (uint256) {
        (uint128 left, uint128 q, uint128 fee) = router.getSwapOut(pair, amountIn, false);
        assertEq(left, 0);
        _setBalance(USDG, trader, amountIn);
        uint256 xb = IERC20(tokenX).balanceOf(trader);
        vm.prank(trader);
        assertEq(router.swapExactTokensForTokens(amountIn, q, _path(USDG, tokenX, binStep), trader, block.timestamp), q);
        assertEq(IERC20(tokenX).balanceOf(trader) - xb, q);
        return fee;
    }

    function _collect(ILBPair pair, Fees memory) internal {
        (uint128 pfx, uint128 pfy) = pair.getProtocolFees();
        IERC20 x = pair.getTokenX();
        IERC20 y = pair.getTokenY();
        vm.expectRevert();
        vm.prank(trader);
        pair.collectProtocolFees();
        uint256 bx = x.balanceOf(DEPLOYER);
        uint256 by = y.balanceOf(DEPLOYER);
        vm.prank(DEPLOYER);
        pair.collectProtocolFees();
        // LB leaves 1 wei per token in the fee slot to keep the storage warm
        assertEq(x.balanceOf(DEPLOYER) - bx, pfx - 1);
        assertEq(y.balanceOf(DEPLOYER) - by, pfy - 1);
        (pfx, pfy) = pair.getProtocolFees();
        assertEq(pfx, 1);
        assertEq(pfy, 1);
    }

    function _withdrawAll(ILBPair pair, address lp, uint24 id0) internal {
        Burn memory b = _burnList(lens.getUserBins(address(pair), lp, id0 - BINS, id0 + BINS));
        assertEq(b.ids.length, 2 * BINS + 1);
        uint256[2] memory before = [pair.getTokenX().balanceOf(lp), pair.getTokenY().balanceOf(lp)];
        vm.startPrank(lp);
        LBPair(address(pair)).approveForAll(address(router), true);
        (uint256 ax, uint256 ay) = router.removeLiquidity(
            pair.getTokenX(), pair.getTokenY(), pair.getBinStep(), b.x, b.y, b.ids, b.amounts, lp, block.timestamp
        );
        vm.stopPrank();
        assertEq(ax, b.x, "lens predicted the X a burn returns");
        assertEq(ay, b.y, "lens predicted the Y a burn returns");
        assertEq(pair.getTokenX().balanceOf(lp) - before[0], ax);
        assertEq(pair.getTokenY().balanceOf(lp) - before[1], ay);
        assertEq(lens.getUserBins(address(pair), lp, id0 - BINS, id0 + BINS).length, 0);
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------------------------------------------------

    /// @dev js/dlmm/strategy.js output for this strategy and range, ABI-decoded.
    function _strategy(string memory strategy, uint24 activeId, uint24 left, uint24 right)
        internal
        returns (int256[] memory deltaIds, uint256[] memory dx, uint256[] memory dy)
    {
        string[] memory cmd = new string[](6);
        cmd[0] = "node";
        cmd[1] = "../web/js/dlmm/test/ffi-strategy.mjs";
        cmd[2] = strategy;
        cmd[3] = vm.toString(uint256(activeId));
        cmd[4] = vm.toString(uint256(left));
        cmd[5] = vm.toString(uint256(right));
        (deltaIds, dx, dy) = abi.decode(vm.ffi(cmd), (int256[], uint256[], uint256[]));
    }

    function _checkStrategySums(int256[] memory deltaIds, uint256[] memory dx, uint256[] memory dy) internal pure {
        uint256 sx;
        uint256 sy;
        for (uint256 i; i < deltaIds.length; ++i) {
            sx += dx[i];
            sy += dy[i];
        }
        assertEq(sx, 1e18);
        assertEq(sy, 1e18);
    }

    function _params(
        ILBPair pair,
        address lp,
        uint256 amountX,
        uint256 amountY,
        int256[] memory deltaIds,
        uint256[] memory dx,
        uint256[] memory dy
    ) internal view returns (ILBRouter.LiquidityParameters memory) {
        return ILBRouter.LiquidityParameters({
            tokenX: pair.getTokenX(),
            tokenY: pair.getTokenY(),
            binStep: pair.getBinStep(),
            amountX: amountX,
            amountY: amountY,
            amountXMin: amountX * 99 / 100,
            amountYMin: amountY * 99 / 100,
            activeIdDesired: pair.getActiveId(),
            idSlippage: 0,
            deltaIds: deltaIds,
            distributionX: dx,
            distributionY: dy,
            to: lp,
            refundTo: lp,
            deadline: block.timestamp
        });
    }

    function _path(address a, address b, uint256 binStep) internal pure returns (ILBRouter.Path memory p) {
        p.pairBinSteps = new uint256[](1);
        p.pairBinSteps[0] = binStep;
        p.versions = new ILBRouter.Version[](1);
        p.versions[0] = ILBRouter.Version.V2_2;
        p.tokenPath = new IERC20[](2);
        p.tokenPath[0] = IERC20(a);
        p.tokenPath[1] = IERC20(b);
    }

    function _burnList(PalantiusLens.UserBin[] memory ub) internal pure returns (Burn memory b) {
        b.ids = new uint256[](ub.length);
        b.amounts = new uint256[](ub.length);
        for (uint256 i; i < ub.length; ++i) {
            b.ids[i] = ub[i].id;
            b.amounts[i] = ub[i].balance;
            b.x += ub[i].amountX;
            b.y += ub[i].amountY;
        }
    }

    /// @dev The pair's token balances equal LP reserves plus uncollected protocol fees, and the bins add up.
    function _checkAccounting(ILBPair pair) internal view {
        (uint128 rx, uint128 ry) = pair.getReserves();
        (uint128 fx, uint128 fy) = pair.getProtocolFees();
        assertEq(pair.getTokenX().balanceOf(address(pair)), uint256(rx) + fx, "X balance == reserves + protocol fees");
        assertEq(pair.getTokenY().balanceOf(address(pair)), uint256(ry) + fy, "Y balance == reserves + protocol fees");
        PalantiusLens.Bin[] memory bins = lens.getNonEmptyBins(address(pair), 0, type(uint24).max, 1001);
        uint256 sx;
        uint256 sy;
        for (uint256 i; i < bins.length; ++i) {
            sx += bins[i].reserveX;
            sy += bins[i].reserveY;
        }
        assertEq(sx, rx, "bins sum to reserves (X)");
        assertEq(sy, ry, "bins sum to reserves (Y)");
    }

    function _checkExactTransfers(address token, uint256 amount) internal {
        address a = makeAddr(string.concat("holder-", vm.toString(token)));
        address b = makeAddr(string.concat("receiver-", vm.toString(token)));
        _setBalance(token, a, amount);
        assertEq(IERC20(token).balanceOf(a), amount, "funded");
        vm.prank(a);
        assertTrue(IERC20(token).transfer(b, amount / 2));
        assertEq(IERC20(token).balanceOf(b), amount / 2, "transfer arrives whole (no fee on transfer)");
        assertEq(IERC20(token).balanceOf(a), amount - amount / 2);
        vm.prank(a);
        IERC20(token).approve(address(this), type(uint256).max);
        address someContract = address(d.lens); // a contract recipient (pairs are contracts)
        uint256 before = IERC20(token).balanceOf(someContract);
        assertTrue(IERC20(token).transferFrom(a, someContract, amount / 4));
        assertEq(IERC20(token).balanceOf(someContract) - before, amount / 4, "transferFrom to a contract arrives whole");
        vm.warp(block.timestamp + 7 days);
        assertEq(IERC20(token).balanceOf(b), amount / 2, "balance does not drift with time (no rebasing by clock)");
    }

    /**
     * @dev Sets `who`'s balance to exactly `amount`, like forge's deal(). The stock tokens and WETH take deal().
     * USDG does not: it keeps each balance in the low 64 bits of a packed slot, so deal()'s storage search finds no
     * slot it can write whole. USDG is moved from (or back to) a real holder instead, the WETH/USDG 0.01% pool.
     */
    function _setBalance(address token, address who, uint256 amount) internal {
        if (token != USDG) {
            deal(token, who, amount);
            return;
        }
        uint256 have = IERC20(USDG).balanceOf(who);
        if (have > amount) {
            vm.prank(who);
            IERC20(USDG).transfer(USDG_HOLDER, have - amount);
        } else if (have < amount) {
            require(IERC20(USDG).balanceOf(USDG_HOLDER) >= amount - have, "USDG holder has too little at this block");
            vm.prank(USDG_HOLDER);
            IERC20(USDG).transfer(who, amount - have);
        }
        assertEq(IERC20(USDG).balanceOf(who), amount, "USDG balance set");
    }

    /// @dev the token/USDG Uniswap v3 pool with the most in-range liquidity among fee tiers 100, 500, 3000, 10000
    function _deepestPool(address token) internal view returns (address best) {
        uint24[4] memory tiers = [uint24(100), 500, 3000, 10_000];
        uint128 most;
        for (uint256 i; i < tiers.length; ++i) {
            address pool = V3_FACTORY.getPool(token, USDG, tiers[i]);
            if (pool == address(0)) continue;
            uint128 l = IUniswapV3PoolLike(pool).liquidity();
            if (l > most) (most, best) = (l, pool);
        }
        require(best != address(0), "no token/USDG Uniswap v3 pool with liquidity");
    }

    /**
     * @dev 128.128 price of raw USDG per raw token from a token/USDG Uniswap v3 pool's slot0, whichever side of the
     * pool the token is on. Falls back to `fallbackUsd` if the pool reads outside [minUsd, maxUsd] (an empty or
     * stale pool).
     */
    function _refPrice128(address pool, address token, uint256 minUsd, uint256 maxUsd, uint256 fallbackUsd)
        internal
        view
        returns (uint256 price128)
    {
        IUniswapV3PoolLike v3 = IUniswapV3PoolLike(pool);
        (uint160 sqrtP,,,,,,) = v3.slot0();
        // v3 price = raw token1 per raw token0 = (sqrtP / 2^96)^2, which is sqrtP^2 / 2^64 in 128.128
        uint256 p = uint256(sqrtP).mulShiftRoundDown(uint256(sqrtP), 64);
        if (v3.token0() == token) {
            assertEq(v3.token1(), USDG, "reference pool is token/USDG");
            price128 = p;
        } else {
            assertEq(v3.token0(), USDG, "reference pool is USDG/token");
            assertEq(v3.token1(), token, "reference pool is USDG/token");
            price128 = p == 0 ? 0 : type(uint256).max / p; // 2^256 / p: raw USDG per raw token
        }
        uint8 dX = IERC20Metadata(token).decimals();
        uint256 usdE6 = price128.mulShiftRoundDown(10 ** dX, 128); // USDG has 6 dp: raw USDG per whole token
        if (sqrtP == 0 || usdE6 < minUsd * 1e6 || usdE6 > maxUsd * 1e6) {
            console2.log("  reference pool out of range, using the fallback price", fallbackUsd);
            price128 = (fallbackUsd * 1e6 << 128) / 10 ** dX;
        } else {
            console2.log("  reference price from Uniswap v3 (USD, 6 dp):", usdE6);
        }
    }
}
