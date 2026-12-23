// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {HandoverEscrow} from "../src/HandoverEscrow.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// The smallest smart wallet: a contract that vouches for its owner's signatures (EIP-1271).
contract SmartWallet is IERC1271 {
    address immutable owner;

    constructor(address _owner) {
        owner = _owner;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        return ECDSA.recover(hash, signature) == owner ? IERC1271.isValidSignature.selector : bytes4(0);
    }

    function reclaim(HandoverEscrow escrow, bytes32 id) external {
        require(msg.sender == owner);
        escrow.reclaim(id);
    }
}

contract GaslessFundingTest is Test {
    HandoverEscrow escrow;
    MockUSDC usdc;

    address owner = makeAddr("owner");
    address operator = makeAddr("operator");
    address treasury = makeAddr("treasury");
    address payee = makeAddr("payee");
    address relayer = makeAddr("relayer"); // pays gas; can be anyone
    uint256 payerPk;
    address payer; // the shopper's agent wallet — holds ZERO ETH
    uint256 attackerPk;
    address attacker;
    uint256 attestorPk;
    address attestor;

    uint256 constant PAYEE_AMOUNT = 120_000000;
    uint256 constant FEE_AMOUNT = 18_000000;
    uint256 constant TOTAL = PAYEE_AMOUNT + FEE_AMOUNT;

    function setUp() public {
        (payer, payerPk) = makeAddrAndKey("payer");
        (attacker, attackerPk) = makeAddrAndKey("attacker");
        (attestor, attestorPk) = makeAddrAndKey("attestor");
        usdc = new MockUSDC();
        escrow = new HandoverEscrow(address(usdc), treasury, operator, attestor, owner);
        usdc.mint(payer, TOTAL * 3);
        // deliberately: payer gets NO ether. vm.deal(payer, 0) is the default.
        assertEq(payer.balance, 0, "payer must hold zero ETH");
    }

    function _signAuth(uint256 pk, address from, uint256 value, bytes32 nonce)
        internal
        view
        returns (bytes memory)
    {
        bytes32 structHash = keccak256(
            abi.encode(
                usdc.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(),
                from,
                address(escrow),
                value,
                uint256(0), // validAfter
                block.timestamp + 1 hours, // validBefore
                nonce
            )
        );
        bytes32 domainSep = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes("Mock USD Coin")),
                keccak256(bytes("1")),
                block.chainid,
                address(usdc)
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSep, structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _open(bytes32 id) internal {
        vm.prank(operator);
        escrow.open(id, payer, payee, PAYEE_AMOUNT, FEE_AMOUNT, uint64(block.timestamp + 1 days));
    }

    function test_GaslessFund_PayerNeverTouchesChain() public {
        bytes32 id = keccak256("bid-G1");
        _open(id);
        bytes32 nonce = keccak256("auth-1");
        bytes memory sig = _signAuth(payerPk, payer, TOTAL, nonce);

        // relayer submits and pays gas; the payer sent zero transactions
        vm.prank(relayer);
        escrow.fundWithAuthorization(id, 0, block.timestamp + 1 hours, nonce, sig);

        assertEq(usdc.balanceOf(address(escrow)), TOTAL, "escrow funded");
        assertEq(uint8(escrow.stateOf(id)), uint8(HandoverEscrow.State.Funded));
        assertEq(payer.balance, 0, "payer still holds zero ETH");
    }

    function test_GaslessFund_RejectsNonPayerSignature() public {
        bytes32 id = keccak256("bid-G2");
        _open(id);
        bytes32 nonce = keccak256("auth-2");
        usdc.mint(attacker, TOTAL);
        // attacker signs an authorization for THEIR funds — but escrow pulls from e.payer,
        // so the recovered signer won't match `from` and the token rejects it.
        bytes memory sig = _signAuth(attackerPk, payer, TOTAL, nonce);

        vm.prank(relayer);
        vm.expectRevert(bytes("EIP3009: invalid signature"));
        escrow.fundWithAuthorization(id, 0, block.timestamp + 1 hours, nonce, sig);
    }

    function test_GaslessFund_NonceReplayAcrossEscrowsRejected() public {
        bytes32 id1 = keccak256("bid-G3a");
        bytes32 id2 = keccak256("bid-G3b");
        _open(id1);
        _open(id2);
        bytes32 nonce = keccak256("auth-3");
        bytes memory sig = _signAuth(payerPk, payer, TOTAL, nonce);

        vm.prank(relayer);
        escrow.fundWithAuthorization(id1, 0, block.timestamp + 1 hours, nonce, sig);

        // same signed authorization replayed against a second escrow must fail
        vm.prank(relayer);
        vm.expectRevert(bytes("EIP3009: authorization used"));
        escrow.fundWithAuthorization(id2, 0, block.timestamp + 1 hours, nonce, sig);
    }

    function test_DirectReceiveByAttackerRejected() public {
        // the token's payee==caller rule: an attacker can't submit the payer's
        // authorization to pull funds anywhere but the escrow contract itself.
        bytes32 nonce = keccak256("auth-4");
        bytes memory sig = _signAuth(payerPk, payer, TOTAL, nonce);

        vm.prank(attacker);
        vm.expectRevert(bytes("EIP3009: caller must be the payee"));
        usdc.receiveWithAuthorization(payer, address(escrow), TOTAL, 0, block.timestamp + 1 hours, nonce, sig);
    }

    function test_GaslessFund_ExpiredAuthorizationRejected() public {
        bytes32 id = keccak256("bid-G5");
        _open(id);
        bytes32 nonce = keccak256("auth-5");
        bytes memory sig = _signAuth(payerPk, payer, TOTAL, nonce);

        vm.warp(block.timestamp + 2 hours); // past validBefore
        vm.prank(relayer);
        vm.expectRevert(bytes("EIP3009: authorization expired"));
        escrow.fundWithAuthorization(id, 0, block.timestamp - 1 hours, nonce, sig);
    }

    function test_GaslessFund_FullLifecycleToRelease() public {
        // zero-ETH shopper funds gaslessly; attestation releases to traveler + treasury
        bytes32 id = keccak256("bid-G6");
        _open(id);
        bytes32 nonce = keccak256("auth-6");
        bytes memory sig = _signAuth(payerPk, payer, TOTAL, nonce);
        vm.prank(relayer);
        escrow.fundWithAuthorization(id, 0, block.timestamp + 1 hours, nonce, sig);

        uint64 deadline = uint64(block.timestamp + 15 minutes);
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("HandoverAttestation(bytes32 escrowId,uint8 action,uint64 deadline)"), id, uint8(1), deadline
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", escrow.domainSeparator(), structHash));
        (uint8 av, bytes32 ar, bytes32 as_) = vm.sign(attestorPk, digest);

        vm.prank(relayer);
        escrow.release(id, deadline, abi.encodePacked(ar, as_, av));

        assertEq(usdc.balanceOf(payee), PAYEE_AMOUNT);
        assertEq(usdc.balanceOf(treasury), FEE_AMOUNT);
        assertEq(payer.balance, 0, "payer never held ETH end-to-end");
    }

    // ---- smart-contract wallets ----

    function _openFor(bytes32 id, address from, address to) internal {
        usdc.mint(from, TOTAL);
        vm.prank(operator);
        escrow.open(id, from, to, PAYEE_AMOUNT, FEE_AMOUNT, uint64(block.timestamp + 1 days));
    }

    function _attest(bytes32 id, uint8 action, uint64 deadline) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("HandoverAttestation(bytes32 escrowId,uint8 action,uint64 deadline)"), id, action, deadline
            )
        );
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(attestorPk, keccak256(abi.encodePacked("\x19\x01", escrow.domainSeparator(), structHash)));
        return abi.encodePacked(r, s, v);
    }

    function test_SmartWallets_FundAndGetPaid() public {
        address shopper = address(new SmartWallet(payer));
        address traveler = address(new SmartWallet(attacker));
        bytes32 id = keccak256("bid-S1");
        _openFor(id, shopper, traveler);
        bytes memory sig = _signAuth(payerPk, shopper, TOTAL, "s1");
        vm.prank(relayer);
        escrow.fundWithAuthorization(id, 0, block.timestamp + 1 hours, "s1", sig);
        assertEq(usdc.balanceOf(shopper), 0);

        uint64 deadline = uint64(block.timestamp + 15 minutes);
        escrow.release(id, deadline, _attest(id, 1, deadline));
        assertEq(usdc.balanceOf(traveler), PAYEE_AMOUNT);
        assertEq(usdc.balanceOf(treasury), FEE_AMOUNT);
    }

    function test_SmartWallet_RejectsSignatureFromNonOwner() public {
        address shopper = address(new SmartWallet(payer));
        bytes32 id = keccak256("bid-S2");
        _openFor(id, shopper, payee);
        bytes memory sig = _signAuth(attackerPk, shopper, TOTAL, "s2");
        vm.expectRevert(bytes("EIP3009: invalid signature"));
        escrow.fundWithAuthorization(id, 0, block.timestamp + 1 hours, "s2", sig);
        assertEq(uint8(escrow.stateOf(id)), uint8(HandoverEscrow.State.Opened));
    }

    function test_SmartWallet_RefundAndReclaimReturnTheMoney() public {
        SmartWallet shopper = new SmartWallet(payer);
        bytes32 a = keccak256("bid-S3");
        bytes32 b = keccak256("bid-S4");
        _openFor(a, address(shopper), payee);
        _openFor(b, address(shopper), payee);
        escrow.fundWithAuthorization(
            a, 0, block.timestamp + 1 hours, "s3", _signAuth(payerPk, address(shopper), TOTAL, "s3")
        );
        escrow.fundWithAuthorization(
            b, 0, block.timestamp + 1 hours, "s4", _signAuth(payerPk, address(shopper), TOTAL, "s4")
        );

        uint64 deadline = uint64(block.timestamp + 15 minutes);
        escrow.refund(a, deadline, _attest(a, 2, deadline));
        vm.warp(block.timestamp + 1 days + 1);
        vm.prank(payer);
        shopper.reclaim(escrow, b);
        assertEq(usdc.balanceOf(address(shopper)), TOTAL * 2);
    }
}
