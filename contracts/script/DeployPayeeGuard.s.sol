// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PayeeGuard} from "../src/PayeeGuard.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";

/// @notice Deploys PayeeGuard (verified-payee invoice payments in tUSD8).
///   - Aevum testnet and `make fork`: uses the real tUSD8.
///   - `make anvil` (chain 31337) only: deploys MockUSD8 first and mints 1,000 to the deployer.
///   - Anywhere else it stops, rather than deploy a token anyone can mint.
///
///   make deploy-payee-fork                  # `make fork` on 127.0.0.1:8555
///   make deploy-payee-aevum ACCOUNT=deployer # uses a keystore made with `cast wallet import`
contract DeployPayeeGuard is Script {
    address constant AEVUM_TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;
    uint256 constant ANVIL_CHAIN = 31337;
    uint256 constant FORK_CHAIN = 440050;

    function run() external returns (PayeeGuard guard, address token) {
        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();

        if (AEVUM_TUSD8.code.length > 0) {
            token = AEVUM_TUSD8;
        } else {
            require(block.chainid == ANVIL_CHAIN, "tUSD8 not found on this chain. Check the RPC (Aevum testnet is 44005).");
            MockUSD8 mock = new MockUSD8();
            mock.mint(deployer, 1_000e6);
            token = address(mock);
        }
        guard = new PayeeGuard(IERC20(token));
        vm.stopBroadcast();

        console.log("chainId    ", block.chainid);
        console.log("token      ", token);
        console.log("PayeeGuard ", address(guard));
        console.log("deployer   ", deployer);
    }
}
