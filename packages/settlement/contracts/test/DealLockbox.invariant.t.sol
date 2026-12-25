// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {DealLockbox} from "../src/DealLockbox.sol";
import {LockboxFixture} from "./DealLockbox.t.sol";

/// Many deals at once, random people trying random steps at random times.
contract LockboxHandler is LockboxFixture {
    bytes32[] public ids;

    constructor() {
        _deploy();
    }

    function lockbox() external view returns (DealLockbox) {
        return box;
    }

    function count() external view returns (uint256) {
        return ids.length;
    }

    function balances() external view returns (uint256 inBox, uint256 outside) {
        inBox = usdc.balanceOf(address(box));
        outside = usdc.balanceOf(buyer) + usdc.balanceOf(traveler) + usdc.balanceOf(mnbr);
    }

    function supply() external view returns (uint256) {
        return usdc.totalSupply();
    }

    function open(uint256 amount, uint256 fee) external {
        DealLockbox.Deal memory d = _deal();
        d.travelerAmount = uint128(bound(amount, 1, LIMIT / 2));
        d.fee = uint128(bound(fee, 0, LIMIT / 2));
        d.salt = ids.length + 100;
        d.claimFrom = uint64(block.timestamp + (amount % 3) * 2 days);
        usdc.mint(buyer, uint256(d.travelerAmount) + d.fee);
        ids.push(_fund(d));
    }

    function act(uint256 dealSeed, uint256 who, uint256 what) external {
        if (ids.length == 0) return;
        bytes32 id = ids[dealSeed % ids.length];
        address[5] memory people = [buyer, traveler, arbitrator, mnbr, stranger];
        what = what % 7;
        bytes memory call;
        if (what == 0) call = abi.encodeCall(box.confirmDelivery, (id));
        if (what == 1) call = abi.encodeCall(box.reportProblem, (id));
        if (what == 2) call = abi.encodeCall(box.claimDelivery, (id));
        if (what == 3) call = abi.encodeCall(box.cancel, (id));
        if (what == 4) call = abi.encodeCall(box.rule, (id, true));
        if (what == 5) call = abi.encodeCall(box.rule, (id, false));
        if (what == 6) call = abi.encodeCall(box.settle, (id));
        // Usually the right person (so deals progress), sometimes a random one.
        address right = what < 2 ? buyer : what < 4 ? traveler : arbitrator;
        vm.prank(who % 4 == 0 ? people[who / 4 % 5] : right);
        (bool ok,) = address(box).call(call);
        ok; // refused steps are expected; the money checks below are what matter
    }

    function wait_(uint256 time) external {
        skip(bound(time, 1 hours, 5 days));
    }

    function blockFeeWallet(bool value) external {
        usdc.setBlocked(mnbr, value);
    }

    /// After everyone disappears, a stranger can still finish every deal.
    function finishEverythingAsAStranger() external {
        usdc.setBlocked(mnbr, false);
        skip(200 days);
        for (uint256 i; i < ids.length; i++) {
            DealLockbox.State s = _state(ids[i]);
            if (s == DealLockbox.State.Paid || s == DealLockbox.State.Refunded) continue;
            vm.prank(stranger);
            box.settle(ids[i]);
        }
        if (box.unpaidFees(mnbr) > 0) box.collectUnpaidFee(mnbr);
    }
}

contract DealLockboxInvariant is LockboxFixture {
    LockboxHandler handler;

    function setUp() public {
        handler = new LockboxHandler();
        bytes4[] memory selectors = new bytes4[](5);
        selectors[0] = LockboxHandler.open.selector;
        selectors[1] = LockboxHandler.act.selector;
        selectors[2] = LockboxHandler.wait_.selector;
        selectors[3] = LockboxHandler.blockFeeWallet.selector;
        selectors[4] = LockboxHandler.act.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    /// The lockbox holds exactly what open deals and undelivered fees are owed.
    function invariant_LockboxHoldsExactlyWhatItOwes() public view {
        DealLockbox b = handler.lockbox();
        uint256 owed = b.unpaidFees(mnbr);
        for (uint256 i; i < handler.count(); i++) {
            DealLockbox.Record memory r = b.getDeal(handler.ids(i));
            if (r.state != DealLockbox.State.Paid && r.state != DealLockbox.State.Refunded) {
                owed += uint256(r.travelerAmount) + r.fee;
            }
        }
        (uint256 inBox, uint256 outside) = handler.balances();
        assertEq(inBox, owed);
        assertEq(inBox + outside, handler.supply(), "money reached someone outside the deals");
    }

    /// Money can never get stuck: with everyone gone, a stranger empties the lockbox
    /// and every cent lands with the people named in the deals.
    function afterInvariant() public {
        handler.finishEverythingAsAStranger();
        (uint256 inBox, uint256 outside) = handler.balances();
        assertEq(inBox, 0, "stuck money");
        assertEq(outside, handler.supply());
    }
}
