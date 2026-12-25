// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @dev EIP-3009 surface of native USDC (v2.2); accepts plain-key and smart-wallet signatures.
interface IUSDCAuthorization {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external;
}

/**
 * @title DealLockbox
 * @notice Holds a buyer's USDC for one deal until the deal's own rules pay the traveler or
 *         refund the buyer. It has no owner, no admin and no upgrade path, and it does not
 *         need MNBR: every step can be sent directly by the people named in the deal, and
 *         every deadline can be enforced by anyone.
 *
 *         How a funded deal ends:
 *           1. Buyer confirms          -> problem window  -> traveler paid
 *           2. Traveler claims, buyer silent -> silence window -> traveler paid
 *           3. Buyer reports a problem -> arbitrator pays the traveler or refunds the buyer
 *           4. No claim by deliverBy   -> buyer refunded
 *           5. Arbitrator is silent    -> traveler paid if the buyer had confirmed,
 *                                         otherwise buyer refunded
 *         The traveler can also cancel at any point, which refunds the buyer.
 *
 * @dev    USDC sent here with a plain transfer belongs to no deal and cannot be recovered.
 */
contract DealLockbox is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice The terms both sides agree to. Nothing here can change after signing.
    struct Deal {
        address buyer;
        address traveler;
        address arbitrator;
        address feeRecipient;
        uint128 travelerAmount; // USDC base units (6 dp)
        uint128 fee; // USDC base units; only charged if the traveler is paid
        uint64 fundBy; // last second the deal can be funded
        uint64 claimFrom; // first second the traveler can claim delivery
        uint64 deliverBy; // last second the traveler can claim delivery
        uint32 problemWindow; // seconds to report a problem after confirming
        uint32 silenceWindow; // seconds to answer an unconfirmed delivery claim
        uint32 rulingWindow; // seconds the arbitrator has to decide
        bytes32 termsHash; // hash of the written agreement (item, price, place)
        uint256 salt; // makes otherwise identical deals distinct
    }

    enum State {
        None,
        Funded,
        Claimed,
        Confirmed,
        Disputed,
        Paid,
        Refunded
    }

    enum Action {
        ConfirmDelivery,
        ReportProblem,
        ClaimDelivery,
        Cancel,
        RulePayTraveler,
        RuleRefundBuyer
    }

    struct Record {
        address buyer;
        uint64 deadline; // when the current state's window closes
        State state;
        bool confirmed; // did the buyer confirm before reporting a problem?
        address traveler;
        uint32 problemWindow;
        uint32 silenceWindow;
        uint32 rulingWindow;
        address arbitrator;
        uint64 claimFrom;
        address feeRecipient;
        uint128 travelerAmount;
        uint128 fee;
    }

    uint256 public constant MIN_WINDOW = 1 hours;
    uint256 public constant MAX_WINDOW = 30 days;
    uint256 public constant MAX_DELIVERY_TIME = 180 days;

    bytes32 public constant DEAL_TYPEHASH = keccak256(
        "Deal(address buyer,address traveler,address arbitrator,address feeRecipient,uint128 travelerAmount,uint128 fee,uint64 fundBy,uint64 claimFrom,uint64 deliverBy,uint32 problemWindow,uint32 silenceWindow,uint32 rulingWindow,bytes32 termsHash,uint256 salt)"
    );
    bytes32 public constant ACTION_TYPEHASH =
        keccak256("DealAction(bytes32 dealId,uint8 action,uint256 expiresAt)");

    IERC20 public immutable usdc;
    /// @notice Most USDC one deal may lock. Fixed for this lockbox forever.
    uint256 public immutable maxDealTotal;

    mapping(bytes32 dealId => Record) private _records;
    /// @notice Fees that could not be delivered when their deal paid out.
    mapping(address recipient => uint256) public unpaidFees;

    event DealFunded(
        bytes32 indexed dealId,
        address indexed buyer,
        address indexed traveler,
        address arbitrator,
        uint256 travelerAmount,
        uint256 fee,
        uint256 deliverBy,
        bytes32 termsHash
    );
    event DeliveryClaimed(bytes32 indexed dealId, uint256 answerBy);
    event DeliveryConfirmed(bytes32 indexed dealId, uint256 reportBy);
    event ProblemReported(bytes32 indexed dealId, uint256 ruleBy);
    event DealCancelled(bytes32 indexed dealId);
    event DealRuled(bytes32 indexed dealId, bool travelerPaid);
    event DealPaid(bytes32 indexed dealId, uint256 travelerAmount, uint256 fee);
    event DealRefunded(bytes32 indexed dealId, uint256 amount);
    event FeeUndelivered(address indexed recipient, uint256 amount);
    event FeeCollected(address indexed recipient, uint256 amount);

    error InvalidDeal();
    error OverDealLimit();
    error OfferExpired();
    error AlreadyFunded();
    error BadSignature();
    error SignatureExpired();
    error NotAllowed();
    error WrongState();
    error TooLate();
    error TooEarly();
    error NothingToCollect();

    constructor(IERC20 usdc_, uint256 maxDealTotal_) EIP712("MNBR Deal Lockbox", "1") {
        if (address(usdc_).code.length == 0 || maxDealTotal_ == 0) revert InvalidDeal();
        usdc = usdc_;
        maxDealTotal = maxDealTotal_;
    }

    // --- lock the money ---

    /// @notice The buyer locks the money for a deal the traveler has signed.
    ///         Needs a USDC approve() first. Sending this is the buyer's agreement.
    function fund(Deal calldata deal, bytes calldata travelerSignature)
        external
        nonReentrant
        returns (bytes32 dealId)
    {
        if (msg.sender != deal.buyer) revert NotAllowed();
        dealId = _lock(deal, travelerSignature);
        usdc.safeTransferFrom(deal.buyer, address(this), uint256(deal.travelerAmount) + deal.fee);
    }

    /// @notice Same, but anyone may send it (and pay the network fee) for the buyer.
    /// @dev    The buyer signs a USDC ReceiveWithAuthorization whose nonce IS the deal id,
    ///         so that one signature agrees to these exact terms and cannot fund other ones.
    function fundWithAuthorization(
        Deal calldata deal,
        bytes calldata travelerSignature,
        uint256 validAfter,
        uint256 validBefore,
        bytes calldata buyerPaymentSignature
    ) external nonReentrant returns (bytes32 dealId) {
        dealId = _lock(deal, travelerSignature);
        IUSDCAuthorization(address(usdc)).receiveWithAuthorization(
            deal.buyer,
            address(this),
            uint256(deal.travelerAmount) + deal.fee,
            validAfter,
            validBefore,
            dealId,
            buyerPaymentSignature
        );
    }

    // --- steps taken by the people in the deal ---

    /// @notice Buyer: "I have the item." Starts the problem window.
    function confirmDelivery(bytes32 dealId) external nonReentrant {
        _actDirectly(dealId, Action.ConfirmDelivery);
    }

    /// @notice Buyer: "Something is wrong." Hands the decision to the arbitrator.
    function reportProblem(bytes32 dealId) external nonReentrant {
        _actDirectly(dealId, Action.ReportProblem);
    }

    /// @notice Traveler: "I delivered it." Starts the silence window. Not before claimFrom.
    function claimDelivery(bytes32 dealId) external nonReentrant {
        _actDirectly(dealId, Action.ClaimDelivery);
    }

    /// @notice Traveler: "I can't do this." Refunds the buyer in full.
    function cancel(bytes32 dealId) external nonReentrant {
        _actDirectly(dealId, Action.Cancel);
    }

    /// @notice Arbitrator: choose one of the only two possible outcomes.
    function rule(bytes32 dealId, bool payTraveler) external nonReentrant {
        _actDirectly(dealId, payTraveler ? Action.RulePayTraveler : Action.RuleRefundBuyer);
    }

    /// @notice Any step above, signed by the right person and sent by anyone.
    function actWithSignature(bytes32 dealId, Action action, uint256 expiresAt, bytes calldata signature)
        external
        nonReentrant
    {
        if (block.timestamp > expiresAt) revert SignatureExpired();
        Record storage r = _records[dealId];
        if (r.state == State.None) revert WrongState();
        bytes32 digest =
            _hashTypedDataV4(keccak256(abi.encode(ACTION_TYPEHASH, dealId, uint8(action), expiresAt)));
        if (!SignatureChecker.isValidSignatureNow(_actorFor(r, action), digest, signature)) {
            revert BadSignature();
        }
        _act(dealId, r, action);
    }

    // --- steps anyone can take ---

    /// @notice Finish a deal whose current deadline has passed.
    function settle(bytes32 dealId) external nonReentrant {
        Record storage r = _records[dealId];
        State state = r.state;
        if (state == State.None || state == State.Paid || state == State.Refunded) revert WrongState();
        if (block.timestamp <= r.deadline) revert TooEarly();

        if (state == State.Funded) _refund(dealId, r); // rule 4
        else if (state == State.Disputed && !r.confirmed) _refund(dealId, r); // rule 5
        else _pay(dealId, r); // rules 1, 2 and 5
    }

    /// @notice Retry a fee that could not be delivered. It can only go to its recipient.
    function collectUnpaidFee(address recipient) external nonReentrant {
        uint256 amount = unpaidFees[recipient];
        if (amount == 0) revert NothingToCollect();
        unpaidFees[recipient] = 0;
        usdc.safeTransfer(recipient, amount);
        emit FeeCollected(recipient, amount);
    }

    // --- views ---

    function getDeal(bytes32 dealId) external view returns (Record memory) {
        return _records[dealId];
    }

    /// @notice The deal's id, which is also the EIP-712 digest the traveler signs.
    ///         It covers this chain and this contract, so it is valid nowhere else.
    function hashDeal(Deal calldata deal) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(DEAL_TYPEHASH, deal)));
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // --- internal ---

    function _lock(Deal calldata deal, bytes calldata travelerSignature) private returns (bytes32 dealId) {
        _checkTerms(deal);
        dealId = hashDeal(deal);
        if (_records[dealId].state != State.None) revert AlreadyFunded();
        if (!SignatureChecker.isValidSignatureNow(deal.traveler, dealId, travelerSignature)) {
            revert BadSignature();
        }

        _records[dealId] = Record({
            buyer: deal.buyer,
            deadline: deal.deliverBy,
            state: State.Funded,
            confirmed: false,
            traveler: deal.traveler,
            problemWindow: deal.problemWindow,
            silenceWindow: deal.silenceWindow,
            rulingWindow: deal.rulingWindow,
            arbitrator: deal.arbitrator,
            claimFrom: deal.claimFrom,
            feeRecipient: deal.feeRecipient,
            travelerAmount: deal.travelerAmount,
            fee: deal.fee
        });
        emit DealFunded(
            dealId,
            deal.buyer,
            deal.traveler,
            deal.arbitrator,
            deal.travelerAmount,
            deal.fee,
            deal.deliverBy,
            deal.termsHash
        );
    }

    function _checkTerms(Deal calldata d) private view {
        // Everyone who can be paid must be able to receive USDC (the token refuses itself),
        // and the arbitrator must not gain from either outcome.
        if (!_canReceive(d.buyer) || !_canReceive(d.traveler) || !_canReceive(d.feeRecipient)) {
            revert InvalidDeal();
        }
        if (d.arbitrator == address(0) || d.buyer == d.traveler) revert InvalidDeal();
        if (d.arbitrator == d.buyer || d.arbitrator == d.traveler || d.arbitrator == d.feeRecipient) {
            revert InvalidDeal();
        }
        if (d.travelerAmount == 0) revert InvalidDeal();
        if (uint256(d.travelerAmount) + d.fee > maxDealTotal) revert OverDealLimit();

        if (block.timestamp > d.fundBy) revert OfferExpired();
        if (d.deliverBy <= block.timestamp || d.deliverBy > block.timestamp + MAX_DELIVERY_TIME) {
            revert InvalidDeal();
        }
        if (d.claimFrom > d.deliverBy) revert InvalidDeal();
        if (!_windowOk(d.problemWindow) || !_windowOk(d.silenceWindow) || !_windowOk(d.rulingWindow)) {
            revert InvalidDeal();
        }
    }

    function _canReceive(address a) private view returns (bool) {
        return a != address(0) && a != address(this) && a != address(usdc);
    }

    function _windowOk(uint256 window) private pure returns (bool) {
        return window >= MIN_WINDOW && window <= MAX_WINDOW;
    }

    function _actorFor(Record storage r, Action action) private view returns (address) {
        if (action == Action.ConfirmDelivery || action == Action.ReportProblem) return r.buyer;
        if (action == Action.ClaimDelivery || action == Action.Cancel) return r.traveler;
        return r.arbitrator;
    }

    function _actDirectly(bytes32 dealId, Action action) private {
        Record storage r = _records[dealId];
        if (r.state == State.None) revert WrongState();
        if (msg.sender != _actorFor(r, action)) revert NotAllowed();
        _act(dealId, r, action);
    }

    function _act(bytes32 dealId, Record storage r, Action action) private {
        State state = r.state;

        if (action == Action.ConfirmDelivery) {
            uint256 reportBy = block.timestamp + r.problemWindow;
            if (state == State.Claimed) {
                if (block.timestamp > r.deadline) revert TooLate();
                // Confirming can bring the payout forward, never push it back.
                if (r.deadline < reportBy) reportBy = r.deadline;
            } else if (state != State.Funded) {
                revert WrongState();
            }
            r.state = State.Confirmed;
            r.confirmed = true;
            r.deadline = uint64(reportBy);
            emit DeliveryConfirmed(dealId, reportBy);
        } else if (action == Action.ClaimDelivery) {
            if (state != State.Funded) revert WrongState();
            // Stops a claim made long before the buyer expects anything to arrive.
            if (block.timestamp < r.claimFrom) revert TooEarly();
            if (block.timestamp > r.deadline) revert TooLate();
            uint256 answerBy = block.timestamp + r.silenceWindow;
            r.state = State.Claimed;
            r.deadline = uint64(answerBy);
            emit DeliveryClaimed(dealId, answerBy);
        } else if (action == Action.ReportProblem) {
            if (state != State.Claimed && state != State.Confirmed) revert WrongState();
            if (block.timestamp > r.deadline) revert TooLate();
            uint256 ruleBy = block.timestamp + r.rulingWindow;
            r.state = State.Disputed;
            r.deadline = uint64(ruleBy);
            emit ProblemReported(dealId, ruleBy);
        } else if (action == Action.Cancel) {
            if (state == State.Paid || state == State.Refunded) revert WrongState();
            emit DealCancelled(dealId);
            _refund(dealId, r);
        } else {
            if (state != State.Disputed) revert WrongState();
            if (block.timestamp > r.deadline) revert TooLate();
            bool payTraveler = action == Action.RulePayTraveler;
            emit DealRuled(dealId, payTraveler);
            if (payTraveler) _pay(dealId, r);
            else _refund(dealId, r);
        }
    }

    function _pay(bytes32 dealId, Record storage r) private {
        r.state = State.Paid;
        uint256 fee = r.fee;
        address feeRecipient = r.feeRecipient;
        emit DealPaid(dealId, r.travelerAmount, fee);
        usdc.safeTransfer(r.traveler, r.travelerAmount);
        if (fee == 0) return;
        // A fee that can't be delivered (e.g. USDC has blocked the recipient) must never
        // hold up the traveler's money, so it is set aside for a later retry.
        try usdc.transfer(feeRecipient, fee) returns (bool ok) {
            if (ok) return;
        } catch {}
        unpaidFees[feeRecipient] += fee;
        emit FeeUndelivered(feeRecipient, fee);
    }

    function _refund(bytes32 dealId, Record storage r) private {
        r.state = State.Refunded;
        uint256 amount = uint256(r.travelerAmount) + r.fee;
        emit DealRefunded(dealId, amount);
        usdc.safeTransfer(r.buyer, amount);
    }
}
