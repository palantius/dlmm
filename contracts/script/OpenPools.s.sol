// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {ILBFactory} from "../src/interfaces/ILBFactory.sol";
import {ILBPair} from "../src/interfaces/ILBPair.sol";

/// @notice Opens the pools listed in deployments/pools.json on Palantius's factory.
///         A pool that exists already is left alone, so a run that stopped halfway can simply be started again.
///         Price the list right before running it.
contract OpenPools is Script {
    function run() external {
        require(block.chainid == 4663, "not Robinhood Chain");
        string memory j = vm.readFile("deployments/pools.json");
        ILBFactory f = ILBFactory(vm.parseJsonAddress(j, ".factory"));
        address y = vm.parseJsonAddress(j, ".quote");
        address[] memory xs = vm.parseJsonAddressArray(j, ".tokens");
        uint256[] memory ids = vm.parseJsonUintArray(j, ".ids");
        uint256[] memory steps = vm.parseJsonUintArray(j, ".binSteps");
        require(xs.length > 0 && xs.length == ids.length && xs.length == steps.length, "uneven list");
        address expected = vm.envOr("EXPECTED_DEPLOYER", address(0));

        uint256 opened;
        vm.startBroadcast();
        (, address sender,) = vm.readCallers();
        if (expected != address(0)) require(sender == expected, "unexpected sender");
        for (uint256 i; i < xs.length; ++i) {
            if (address(f.getLBPairInformation(IERC20(xs[i]), IERC20(y), steps[i]).LBPair) != address(0)) continue;
            f.createLBPair(IERC20(xs[i]), IERC20(y), uint24(ids[i]), uint16(steps[i]));
            ++opened;
        }
        vm.stopBroadcast();

        for (uint256 i; i < xs.length; ++i) {
            ILBPair p = f.getLBPairInformation(IERC20(xs[i]), IERC20(y), steps[i]).LBPair;
            require(address(p.getTokenX()) == xs[i] && address(p.getTokenY()) == y, "sides");
        }
        console2.log("pools opened", opened);
        console2.log("pools listed", xs.length);
    }
}
