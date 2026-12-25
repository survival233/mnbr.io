// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DealLockbox} from "../src/DealLockbox.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// Real USDC can block an address; the mock has to be able to as well.
contract BlockableUSDC is MockUSDC {
    mapping(address => bool) public blocked;

    function setBlocked(address who, bool value) external {
        blocked[who] = value;
    }

    function _update(address from, address to, uint256 value) internal override {
        require(!blocked[from] && !blocked[to], "blocked");
        super._update(from, to, value);
    }
}

/// The smallest smart wallet: vouches for its owner's signatures (EIP-1271).
contract OwnedWallet is IERC1271 {
    address immutable owner;

    constructor(address _owner) {
        owner = _owner;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        (address who,,) = ECDSA.tryRecover(hash, signature);
        return who == owner ? IERC1271.isValidSignature.selector : bytes4(0);
    }
}

abstract contract LockboxFixture is Test {
    DealLockbox box;
    BlockableUSDC usdc;

    address buyer;
    uint256 buyerPk;
    address traveler;
    uint256 travelerPk;
    address arbitrator;
    uint256 arbitratorPk;
    address mnbr = makeAddr("mnbr");
    address stranger = makeAddr("stranger");

    uint128 constant AMOUNT = 7_000000;
    uint128 constant FEE = 1_050000;
    uint256 constant TOTAL = 8_050000;
    uint256 constant LIMIT = 500_000000;

    function _deploy() internal {
        vm.warp(1_800_000_000);
        (buyer, buyerPk) = makeAddrAndKey("buyer");
        (traveler, travelerPk) = makeAddrAndKey("traveler");
        (arbitrator, arbitratorPk) = makeAddrAndKey("arbitrator");
        usdc = new BlockableUSDC();
        box = new DealLockbox(IERC20(address(usdc)), LIMIT);
        usdc.mint(buyer, TOTAL);
        vm.prank(buyer);
        usdc.approve(address(box), type(uint256).max);
    }

    function _deal() internal view returns (DealLockbox.Deal memory) {
        return DealLockbox.Deal({
            buyer: buyer,
            traveler: traveler,
            arbitrator: arbitrator,
            feeRecipient: mnbr,
            travelerAmount: AMOUNT,
            fee: FEE,
            fundBy: uint64(block.timestamp + 1 days),
            claimFrom: uint64(block.timestamp),
            deliverBy: uint64(block.timestamp + 14 days),
            problemWindow: 48 hours,
            silenceWindow: 7 days,
            rulingWindow: 7 days,
            termsHash: keccak256("one phone, $7, Accra"),
            salt: 1
        });
    }

    function _sig(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _fund(DealLockbox.Deal memory d) internal returns (bytes32) {
        bytes memory sig = _sig(travelerPk, box.hashDeal(d));
        vm.prank(d.buyer);
        return box.fund(d, sig);
    }

    function _paymentSig(uint256 pk, address from, uint256 value, uint256 validBefore, bytes32 nonce)
        internal
        view
        returns (bytes memory)
    {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Mock USD Coin"),
                keccak256("1"),
                block.chainid,
                address(usdc)
            )
        );
        bytes32 body = keccak256(
            abi.encode(
                usdc.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), from, address(box), value, uint256(0), validBefore, nonce
            )
        );
        return _sig(pk, keccak256(abi.encodePacked("\x19\x01", domain, body)));
    }

    function _actionSig(uint256 pk, bytes32 id, DealLockbox.Action action, uint256 expiresAt)
        internal
        view
        returns (bytes memory)
    {
        bytes32 body = keccak256(
            abi.encode(
                keccak256("DealAction(bytes32 dealId,uint8 action,uint256 expiresAt)"), id, uint8(action), expiresAt
            )
        );
        return _sig(pk, keccak256(abi.encodePacked("\x19\x01", box.domainSeparator(), body)));
    }

    function _state(bytes32 id) internal view returns (DealLockbox.State) {
        return box.getDeal(id).state;
    }

    function _assertPaid(bytes32 id) internal view {
        assertEq(uint8(_state(id)), uint8(DealLockbox.State.Paid));
        assertEq(usdc.balanceOf(traveler), AMOUNT, "traveler");
        assertEq(usdc.balanceOf(mnbr), FEE, "fee");
        assertEq(usdc.balanceOf(buyer), 0, "buyer");
        assertEq(usdc.balanceOf(address(box)), 0, "lockbox");
    }

    function _assertRefunded(bytes32 id) internal view {
        assertEq(uint8(_state(id)), uint8(DealLockbox.State.Refunded));
        assertEq(usdc.balanceOf(buyer), TOTAL, "buyer");
        assertEq(usdc.balanceOf(traveler), 0, "traveler");
        assertEq(usdc.balanceOf(mnbr), 0, "fee");
        assertEq(usdc.balanceOf(address(box)), 0, "lockbox");
    }
}

contract DealLockboxTest is LockboxFixture {
    function setUp() public {
        _deploy();
    }

    // ---- the five rules, each at its exact deadline ----

    function test_Rule1_ConfirmedThenPaidAfterProblemWindow() public {
        bytes32 id = _fund(_deal());
        assertEq(usdc.balanceOf(address(box)), TOTAL);
        vm.prank(buyer);
        box.confirmDelivery(id);

        skip(48 hours);
        vm.expectRevert(DealLockbox.TooEarly.selector);
        box.settle(id);

        skip(1);
        vm.prank(stranger); // anyone can finish it: MNBR isn't needed
        box.settle(id);
        _assertPaid(id);
    }

    function test_Rule2_ClaimedAndBuyerSilentThenPaid() public {
        bytes32 id = _fund(_deal());
        vm.prank(traveler);
        box.claimDelivery(id);

        skip(7 days);
        vm.expectRevert(DealLockbox.TooEarly.selector);
        box.settle(id);

        skip(1);
        vm.prank(stranger);
        box.settle(id);
        _assertPaid(id);
    }

    function test_Rule3_ArbitratorPaysTraveler() public {
        bytes32 id = _disputed(false);
        vm.prank(arbitrator);
        box.rule(id, true);
        _assertPaid(id);
    }

    function test_Rule3_ArbitratorRefundsBuyer() public {
        bytes32 id = _disputed(true);
        vm.prank(arbitrator);
        box.rule(id, false);
        _assertRefunded(id);
    }

    function test_Rule4_NoClaimThenRefunded() public {
        bytes32 id = _fund(_deal());
        skip(14 days);
        vm.expectRevert(DealLockbox.TooEarly.selector);
        box.settle(id);

        skip(1);
        vm.prank(stranger);
        box.settle(id);
        _assertRefunded(id);
    }

    function test_Rule5_SilentArbitrator_PaysIfBuyerHadConfirmed() public {
        bytes32 id = _disputed(true);
        skip(7 days);
        vm.expectRevert(DealLockbox.TooEarly.selector);
        box.settle(id);
        skip(1);
        box.settle(id);
        _assertPaid(id);
    }

    function test_Rule5_SilentArbitrator_RefundsIfBuyerNeverConfirmed() public {
        bytes32 id = _disputed(false);
        skip(7 days);
        vm.expectRevert(DealLockbox.TooEarly.selector);
        box.settle(id);
        skip(1);
        box.settle(id);
        _assertRefunded(id);
    }

    function _disputed(bool confirmFirst) internal returns (bytes32 id) {
        id = _fund(_deal());
        if (confirmFirst) {
            vm.prank(buyer);
            box.confirmDelivery(id);
        } else {
            vm.prank(traveler);
            box.claimDelivery(id);
        }
        vm.prank(buyer);
        box.reportProblem(id);
    }

    // ---- cancelling ----

    function test_TravelerCanCancelInEveryOpenState() public {
        uint256 snap = vm.snapshotState();
        for (uint256 i; i < 4; i++) {
            bytes32 id = i == 3 ? _disputed(false) : _fund(_deal());
            if (i == 1) {
                vm.prank(traveler);
                box.claimDelivery(id);
            }
            if (i == 2) {
                vm.prank(buyer);
                box.confirmDelivery(id);
            }
            vm.prank(traveler);
            box.cancel(id);
            _assertRefunded(id);
            vm.revertToState(snap);
        }
    }

    // ---- windows ----

    function test_LastSecondActionsCountAndLaterOnesDoNot() public {
        bytes32 id = _fund(_deal());
        uint256 snap = vm.snapshotState();

        skip(14 days);
        vm.prank(traveler);
        box.claimDelivery(id);
        skip(7 days);
        vm.prank(buyer);
        box.reportProblem(id);
        skip(7 days);
        vm.prank(arbitrator);
        box.rule(id, true);
        _assertPaid(id);

        vm.revertToState(snap);
        skip(14 days + 1);
        vm.prank(traveler);
        vm.expectRevert(DealLockbox.TooLate.selector);
        box.claimDelivery(id);

        vm.revertToState(snap);
        vm.prank(traveler);
        box.claimDelivery(id);
        skip(7 days + 1);
        vm.startPrank(buyer);
        vm.expectRevert(DealLockbox.TooLate.selector);
        box.reportProblem(id);
        vm.expectRevert(DealLockbox.TooLate.selector);
        box.confirmDelivery(id);
        vm.stopPrank();

        vm.revertToState(snap);
        vm.startPrank(buyer);
        box.confirmDelivery(id);
        box.reportProblem(id);
        vm.stopPrank();
        skip(7 days + 1);
        vm.prank(arbitrator);
        vm.expectRevert(DealLockbox.TooLate.selector);
        box.rule(id, false);
    }

    function test_ConfirmingAfterAClaimNeverDelaysThePayout() public {
        bytes32 id = _fund(_deal());
        vm.prank(traveler);
        box.claimDelivery(id);
        uint256 silenceEnds = block.timestamp + 7 days;
        uint256 snap = vm.snapshotState();

        vm.prank(buyer);
        box.confirmDelivery(id); // early: payout comes forward
        assertEq(box.getDeal(id).deadline, block.timestamp + 48 hours);

        vm.revertToState(snap);
        skip(6 days);
        vm.prank(buyer);
        box.confirmDelivery(id); // late: payout stays where it was
        assertEq(box.getDeal(id).deadline, silenceEnds);
    }

    function test_BuyerCanConfirmALateDeliveryUntilRefunded() public {
        bytes32 id = _fund(_deal());
        skip(15 days);
        vm.prank(buyer);
        box.confirmDelivery(id);
        skip(48 hours + 1);
        box.settle(id);
        _assertPaid(id);
    }

    function test_NoClaimBeforeTheAgreedDate() public {
        DealLockbox.Deal memory d = _deal();
        d.claimFrom = uint64(block.timestamp + 10 days);
        bytes32 id = _fund(d);
        DealLockbox.Action claim = DealLockbox.Action.ClaimDelivery;
        uint256 expiry = block.timestamp + 30 days;
        bytes memory signed = _actionSig(travelerPk, id, claim, expiry);

        skip(10 days - 1);
        vm.prank(traveler);
        vm.expectRevert(DealLockbox.TooEarly.selector);
        box.claimDelivery(id);
        vm.expectRevert(DealLockbox.TooEarly.selector);
        box.actWithSignature(id, claim, expiry, signed);

        skip(1);
        vm.prank(traveler);
        box.claimDelivery(id);
        assertEq(box.getDeal(id).deadline, block.timestamp + 7 days);
    }

    function test_BuyerCanConfirmBeforeTheAgreedDate() public {
        DealLockbox.Deal memory d = _deal();
        d.claimFrom = uint64(block.timestamp + 10 days);
        bytes32 id = _fund(d);
        vm.prank(buyer);
        box.confirmDelivery(id);
        skip(48 hours + 1);
        box.settle(id);
        _assertPaid(id);
    }

    function test_TravelerCanCancelBeforeTheAgreedDate() public {
        DealLockbox.Deal memory d = _deal();
        d.claimFrom = d.deliverBy;
        bytes32 id = _fund(d);
        vm.prank(traveler);
        box.cancel(id);
        _assertRefunded(id);
    }

    // ---- who may do what ----

    function test_OnlyTheRightPersonCanAct() public {
        bytes32 id = _fund(_deal());
        address[5] memory everyone = [buyer, traveler, arbitrator, mnbr, stranger];
        for (uint256 i; i < 5; i++) {
            vm.startPrank(everyone[i]);
            if (everyone[i] != buyer) {
                vm.expectRevert(DealLockbox.NotAllowed.selector);
                box.confirmDelivery(id);
                vm.expectRevert(DealLockbox.NotAllowed.selector);
                box.reportProblem(id);
            }
            if (everyone[i] != traveler) {
                vm.expectRevert(DealLockbox.NotAllowed.selector);
                box.claimDelivery(id);
                vm.expectRevert(DealLockbox.NotAllowed.selector);
                box.cancel(id);
            }
            if (everyone[i] != arbitrator) {
                vm.expectRevert(DealLockbox.NotAllowed.selector);
                box.rule(id, true);
                vm.expectRevert(DealLockbox.NotAllowed.selector);
                box.rule(id, false);
            }
            vm.stopPrank();
        }
    }

    function test_ArbitratorHasNoPowerWithoutAProblem() public {
        bytes32 id = _fund(_deal());
        vm.prank(arbitrator);
        vm.expectRevert(DealLockbox.WrongState.selector);
        box.rule(id, true);
        vm.prank(traveler);
        box.claimDelivery(id);
        vm.prank(arbitrator);
        vm.expectRevert(DealLockbox.WrongState.selector);
        box.rule(id, false);
        vm.prank(buyer);
        box.confirmDelivery(id);
        vm.prank(arbitrator);
        vm.expectRevert(DealLockbox.WrongState.selector);
        box.rule(id, true);
    }

    function test_StepsCannotBeRepeatedOrTakenOutOfOrder() public {
        bytes32 id = _fund(_deal());
        vm.startPrank(buyer);
        vm.expectRevert(DealLockbox.WrongState.selector);
        box.reportProblem(id); // nothing delivered yet: the deadline refunds
        box.confirmDelivery(id);
        vm.expectRevert(DealLockbox.WrongState.selector);
        box.confirmDelivery(id);
        vm.stopPrank();
        vm.prank(traveler);
        vm.expectRevert(DealLockbox.WrongState.selector);
        box.claimDelivery(id);
        vm.startPrank(buyer);
        box.reportProblem(id);
        vm.expectRevert(DealLockbox.WrongState.selector);
        box.reportProblem(id); // can't restart the arbitrator's clock
        vm.expectRevert(DealLockbox.WrongState.selector);
        box.confirmDelivery(id);
        vm.stopPrank();
    }

    function test_FinishedDealsAreSealed() public {
        for (uint256 i; i < 2; i++) {
            uint256 snap = vm.snapshotState();
            DealLockbox.Deal memory d = _deal();
            bytes32 id = _fund(d);
            vm.prank(buyer);
            box.confirmDelivery(id);
            vm.prank(buyer);
            box.reportProblem(id);
            vm.prank(arbitrator);
            box.rule(id, i == 0);

            // Give the lockbox someone else's money, so a double payout would succeed.
            usdc.mint(address(box), TOTAL * 5);
            usdc.mint(buyer, TOTAL);
            bytes memory sig = _sig(travelerPk, id);
            vm.startPrank(buyer);
            vm.expectRevert(DealLockbox.AlreadyFunded.selector);
            box.fund(d, sig);
            vm.expectRevert(DealLockbox.WrongState.selector);
            box.confirmDelivery(id);
            vm.expectRevert(DealLockbox.WrongState.selector);
            box.reportProblem(id);
            vm.stopPrank();
            vm.startPrank(traveler);
            vm.expectRevert(DealLockbox.WrongState.selector);
            box.claimDelivery(id);
            vm.expectRevert(DealLockbox.WrongState.selector);
            box.cancel(id);
            vm.stopPrank();
            vm.startPrank(arbitrator);
            vm.expectRevert(DealLockbox.WrongState.selector);
            box.rule(id, true);
            vm.stopPrank();
            skip(365 days);
            vm.expectRevert(DealLockbox.WrongState.selector);
            box.settle(id);
            vm.revertToState(snap);
        }
    }

    function test_UnknownDealsDoNothing() public {
        bytes32 id = keccak256("nope");
        vm.expectRevert(DealLockbox.WrongState.selector);
        box.settle(id);
        vm.expectRevert(DealLockbox.WrongState.selector);
        box.cancel(id);
        vm.expectRevert(DealLockbox.WrongState.selector);
        box.actWithSignature(id, DealLockbox.Action.Cancel, block.timestamp, "");
    }

    // ---- agreeing the deal ----

    function test_ChangingAnyTermBreaksTheTravelersSignature() public {
        DealLockbox.Deal memory d = _deal();
        bytes memory sig = _sig(travelerPk, box.hashDeal(d));
        vm.startPrank(buyer);
        for (uint256 i; i < 12; i++) {
            DealLockbox.Deal memory x = _deal();
            if (i == 0) x.travelerAmount -= 1;
            if (i == 1) x.fee += 1;
            if (i == 2) x.arbitrator = stranger;
            if (i == 3) x.feeRecipient = stranger;
            if (i == 4) x.deliverBy -= 1;
            if (i == 5) x.fundBy += 1;
            if (i == 6) x.problemWindow += 1;
            if (i == 7) x.silenceWindow += 1;
            if (i == 8) x.rulingWindow += 1;
            if (i == 9) x.termsHash = keccak256("two phones");
            if (i == 10) x.salt += 1;
            if (i == 11) x.claimFrom -= 1;
            vm.expectRevert(DealLockbox.BadSignature.selector);
            box.fund(x, sig);
        }
        box.fund(d, sig);
    }

    function test_SignatureIsOnlyValidForThisLockboxAndChain() public {
        DealLockbox.Deal memory d = _deal();
        bytes memory sig = _sig(travelerPk, box.hashDeal(d));
        DealLockbox other = new DealLockbox(IERC20(address(usdc)), LIMIT);
        vm.startPrank(buyer);
        usdc.approve(address(other), TOTAL);
        vm.expectRevert(DealLockbox.BadSignature.selector);
        other.fund(d, sig);
        vm.chainId(block.chainid + 1);
        vm.expectRevert(DealLockbox.BadSignature.selector);
        box.fund(d, sig);
    }

    function test_DealIdMatchesTheStandardEip712Hash() public view {
        DealLockbox.Deal memory d = _deal();
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("MNBR Deal Lockbox"),
                keccak256("1"),
                block.chainid,
                address(box)
            )
        );
        bytes32 typeHash = keccak256(
            "Deal(address buyer,address traveler,address arbitrator,address feeRecipient,uint128 travelerAmount,uint128 fee,uint64 fundBy,uint64 claimFrom,uint64 deliverBy,uint32 problemWindow,uint32 silenceWindow,uint32 rulingWindow,bytes32 termsHash,uint256 salt)"
        );
        bytes32 body = keccak256(
            bytes.concat(
                abi.encode(typeHash, d.buyer, d.traveler, d.arbitrator, d.feeRecipient, d.travelerAmount, d.fee),
                abi.encode(
                    d.fundBy,
                    d.claimFrom,
                    d.deliverBy,
                    d.problemWindow,
                    d.silenceWindow,
                    d.rulingWindow,
                    d.termsHash,
                    d.salt
                )
            )
        );
        assertEq(box.hashDeal(d), keccak256(abi.encodePacked("\x19\x01", domain, body)));
    }

    function test_OnlyTheBuyerCanFundDirectly() public {
        DealLockbox.Deal memory d = _deal();
        bytes memory sig = _sig(travelerPk, box.hashDeal(d));
        vm.prank(stranger); // the buyer approved the lockbox, but didn't agree to this
        vm.expectRevert(DealLockbox.NotAllowed.selector);
        box.fund(d, sig);
    }

    function _expectBadTerms(DealLockbox.Deal memory d, bytes4 err) internal {
        bytes memory sig = _sig(travelerPk, box.hashDeal(d));
        vm.prank(d.buyer);
        vm.expectRevert(err);
        box.fund(d, sig);
    }

    function test_RejectsUnsafeTerms() public {
        for (uint256 i; i < 22; i++) {
            DealLockbox.Deal memory d = _deal();
            if (i == 0) d.traveler = address(0);
            if (i == 1) d.traveler = address(box);
            if (i == 2) d.traveler = address(usdc);
            if (i == 3) d.traveler = buyer;
            if (i == 4) d.arbitrator = address(0);
            if (i == 5) d.arbitrator = buyer;
            if (i == 6) d.arbitrator = traveler;
            if (i == 7) d.arbitrator = mnbr; // MNBR only earns if the traveler wins
            if (i == 8) d.feeRecipient = address(0);
            if (i == 9) d.feeRecipient = address(box);
            if (i == 10) d.feeRecipient = address(usdc);
            if (i == 11) d.travelerAmount = 0;
            if (i == 12) d.deliverBy = uint64(block.timestamp);
            if (i == 13) d.deliverBy = uint64(block.timestamp + 180 days + 1);
            if (i == 14) d.problemWindow = 1 hours - 1;
            if (i == 15) d.silenceWindow = 1 hours - 1;
            if (i == 16) d.rulingWindow = 1 hours - 1;
            if (i == 17) d.problemWindow = 30 days + 1;
            if (i == 18) d.silenceWindow = 30 days + 1;
            if (i == 19) d.rulingWindow = 30 days + 1;
            if (i == 20) d.buyer = address(usdc);
            if (i == 21) d.claimFrom = d.deliverBy + 1;
            _expectBadTerms(d, DealLockbox.InvalidDeal.selector);
        }
        DealLockbox.Deal memory late = _deal();
        late.fundBy = uint64(block.timestamp - 1);
        _expectBadTerms(late, DealLockbox.OfferExpired.selector);
    }

    function test_DealLimit() public {
        DealLockbox.Deal memory d = _deal();
        d.travelerAmount = uint128(LIMIT) - FEE + 1;
        _expectBadTerms(d, DealLockbox.OverDealLimit.selector);
        d.travelerAmount = type(uint128).max;
        d.fee = type(uint128).max;
        _expectBadTerms(d, DealLockbox.OverDealLimit.selector);

        usdc.mint(buyer, LIMIT);
        d.travelerAmount = uint128(LIMIT) - FEE;
        d.fee = FEE;
        _fund(d);
        assertEq(usdc.balanceOf(address(box)), LIMIT);
    }

    function test_UnpaidDealLocksNothing() public {
        DealLockbox.Deal memory d = _deal();
        bytes memory sig = _sig(travelerPk, box.hashDeal(d));
        vm.startPrank(buyer);
        usdc.transfer(stranger, 1);
        vm.expectRevert();
        box.fund(d, sig);
        assertEq(uint8(_state(box.hashDeal(d))), uint8(DealLockbox.State.None));
    }

    function test_ConstructorRejectsBadSetup() public {
        vm.expectRevert(DealLockbox.InvalidDeal.selector);
        new DealLockbox(IERC20(stranger), LIMIT);
        vm.expectRevert(DealLockbox.InvalidDeal.selector);
        new DealLockbox(IERC20(address(usdc)), 0);
    }

    // ---- signed steps: users without network-fee money ----

    function test_WholeDealWithoutBuyerOrTravelerSendingATransaction() public {
        DealLockbox.Deal memory d = _deal();
        bytes32 id = box.hashDeal(d);
        uint256 soon = block.timestamp + 1 hours;
        bytes memory pay = _paymentSig(buyerPk, buyer, TOTAL, soon, id);
        vm.startPrank(stranger);
        box.fundWithAuthorization(d, _sig(travelerPk, id), 0, soon, pay);
        box.actWithSignature(
            id,
            DealLockbox.Action.ClaimDelivery,
            soon,
            _actionSig(travelerPk, id, DealLockbox.Action.ClaimDelivery, soon)
        );
        box.actWithSignature(
            id,
            DealLockbox.Action.ConfirmDelivery,
            soon,
            _actionSig(buyerPk, id, DealLockbox.Action.ConfirmDelivery, soon)
        );
        skip(48 hours + 1);
        box.settle(id);
        _assertPaid(id);
    }

    function test_BuyersPaymentSignatureIsTiedToOneDeal() public {
        DealLockbox.Deal memory agreed = _deal();
        uint256 soon = block.timestamp + 1 hours;
        bytes memory pay = _paymentSig(buyerPk, buyer, TOTAL, soon, box.hashDeal(agreed));
        // A dishonest traveler signs a different deal for the same amount.
        DealLockbox.Deal memory swapped = _deal();
        swapped.arbitrator = stranger;
        bytes memory sig = _sig(travelerPk, box.hashDeal(swapped));
        vm.expectRevert(bytes("EIP3009: invalid signature"));
        box.fundWithAuthorization(swapped, sig, 0, soon, pay);
    }

    function test_SignedStepsRejectForgeryExpiryAndReuse() public {
        bytes32 id = _fund(_deal());
        DealLockbox.Action confirm = DealLockbox.Action.ConfirmDelivery;
        uint256 soon = block.timestamp + 1 hours;

        // the traveler cannot confirm for the buyer
        bytes memory forged = _actionSig(travelerPk, id, confirm, soon);
        vm.expectRevert(DealLockbox.BadSignature.selector);
        box.actWithSignature(id, confirm, soon, forged);

        // a signature for one step, deal or expiry is worthless for another
        bytes memory good = _actionSig(buyerPk, id, confirm, soon);
        vm.expectRevert(DealLockbox.BadSignature.selector);
        box.actWithSignature(id, DealLockbox.Action.ReportProblem, soon, good);
        vm.expectRevert(DealLockbox.BadSignature.selector);
        box.actWithSignature(id, confirm, soon + 1, good);
        usdc.mint(buyer, TOTAL);
        DealLockbox.Deal memory second = _deal();
        second.salt = 2;
        bytes32 id2 = _fund(second);
        vm.expectRevert(DealLockbox.BadSignature.selector);
        box.actWithSignature(id2, confirm, soon, good);

        box.actWithSignature(id, confirm, soon, good);
        vm.expectRevert(DealLockbox.WrongState.selector);
        box.actWithSignature(id, confirm, soon, good);

        skip(1 hours + 1);
        vm.expectRevert(DealLockbox.SignatureExpired.selector);
        box.actWithSignature(id2, confirm, soon, good);
    }

    function test_ArbitratorCanRuleBySignature() public {
        bytes32 id = _disputed(false);
        DealLockbox.Action a = DealLockbox.Action.RuleRefundBuyer;
        bytes memory wrong = _actionSig(travelerPk, id, a, block.timestamp);
        vm.expectRevert(DealLockbox.BadSignature.selector);
        box.actWithSignature(id, a, block.timestamp, wrong);
        box.actWithSignature(id, a, block.timestamp, _actionSig(arbitratorPk, id, a, block.timestamp));
        _assertRefunded(id);
    }

    function test_SmartWalletsWorkForBothSides() public {
        DealLockbox.Deal memory d = _deal();
        d.buyer = address(new OwnedWallet(buyer));
        d.traveler = address(new OwnedWallet(traveler));
        usdc.mint(d.buyer, TOTAL);
        bytes32 id = box.hashDeal(d);
        uint256 soon = block.timestamp + 1 hours;
        bytes memory pay = _paymentSig(buyerPk, d.buyer, TOTAL, soon, id);
        bytes memory wrong = _sig(buyerPk, id);
        vm.expectRevert(DealLockbox.BadSignature.selector);
        box.fundWithAuthorization(d, wrong, 0, soon, pay);
        box.fundWithAuthorization(d, _sig(travelerPk, id), 0, soon, pay);
        DealLockbox.Action confirm = DealLockbox.Action.ConfirmDelivery;
        box.actWithSignature(id, confirm, soon, _actionSig(buyerPk, id, confirm, soon));
        skip(48 hours + 1);
        box.settle(id);
        assertEq(usdc.balanceOf(d.traveler), AMOUNT);
        assertEq(usdc.balanceOf(mnbr), FEE);
    }

    // ---- MNBR's fee can never hold up the traveler ----

    function test_BlockedFeeWalletDoesNotStopThePayout() public {
        bytes32 id = _fund(_deal());
        vm.prank(buyer);
        box.confirmDelivery(id);
        usdc.setBlocked(mnbr, true);
        skip(48 hours + 1);
        box.settle(id);
        assertEq(usdc.balanceOf(traveler), AMOUNT);
        assertEq(box.unpaidFees(mnbr), FEE);
        assertEq(usdc.balanceOf(address(box)), FEE);

        vm.expectRevert(bytes("blocked"));
        box.collectUnpaidFee(mnbr);
        assertEq(box.unpaidFees(mnbr), FEE);

        usdc.setBlocked(mnbr, false);
        vm.prank(stranger);
        box.collectUnpaidFee(mnbr);
        _assertPaid(id);
        vm.expectRevert(DealLockbox.NothingToCollect.selector);
        box.collectUnpaidFee(mnbr);
    }

    function test_BlockedTravelerCanBePaidLater() public {
        bytes32 id = _fund(_deal());
        vm.prank(buyer);
        box.confirmDelivery(id);
        skip(48 hours + 1);
        usdc.setBlocked(traveler, true);
        vm.expectRevert(bytes("blocked"));
        box.settle(id);
        usdc.setBlocked(traveler, false);
        box.settle(id);
        _assertPaid(id);
    }

    function test_ZeroFeeDeal() public {
        DealLockbox.Deal memory d = _deal();
        d.fee = 0;
        bytes32 id = _fund(d);
        vm.prank(buyer);
        box.confirmDelivery(id);
        skip(48 hours + 1);
        box.settle(id);
        assertEq(usdc.balanceOf(traveler), AMOUNT);
        assertEq(usdc.balanceOf(buyer), FEE);
    }

    function testFuzz_FullAmountAlwaysLeaves(uint128 amount, uint128 fee, bool pay) public {
        amount = uint128(bound(amount, 1, LIMIT));
        fee = uint128(bound(fee, 0, LIMIT - amount));
        DealLockbox.Deal memory d = _deal();
        d.travelerAmount = amount;
        d.fee = fee;
        usdc.mint(buyer, LIMIT);
        uint256 before = usdc.balanceOf(buyer);
        bytes32 id = _fund(d);
        vm.prank(traveler);
        box.claimDelivery(id);
        vm.prank(buyer);
        box.reportProblem(id);
        vm.prank(arbitrator);
        box.rule(id, pay);
        assertEq(usdc.balanceOf(address(box)), 0);
        assertEq(usdc.balanceOf(traveler), pay ? amount : 0);
        assertEq(usdc.balanceOf(mnbr), pay ? fee : 0);
        assertEq(usdc.balanceOf(buyer), pay ? before - amount - fee : before);
    }
}
