import Capacitor
import Foundation
import StoreKit
import UIKit

// The hosted mailbox's App Store subscription (docs/mailbox-app-store.md), on StoreKit 2: the plans
// with the buyer's own prices, a purchase carrying billing's token as its appAccountToken, the
// current subscription and whether it renews, Apple's manage sheet, and every transaction StoreKit
// hands the app: a purchase, a renewal, or one left unfinished by a purchase the app didn't see
// through. The JS side (src/mailbox-store.ts) sends each signed transaction to billing, which checks
// Apple's signature itself, and finishes it only once billing has it.
@objc(MailboxStorePlugin)
public class MailboxStorePlugin: CAPPlugin, CAPBridgedPlugin {
	public let identifier = "MailboxStorePlugin"
	public let jsName = "MailboxStore"
	public let pluginMethods: [CAPPluginMethod] = [
		CAPPluginMethod(name: "products", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "purchase", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "current", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "unfinished", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "finish", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "sync", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "manage", returnType: CAPPluginReturnPromise),
	]

	private var updates: Task<Void, Never>?

	override public func load() {
		// Renewals, purchases approved later (Ask to Buy) or made on another device, and, once at
		// launch, any left unfinished. Kept until JS listens, so none is dropped at start-up.
		updates = Task.detached { [weak self] in
			for await result in Transaction.updates {
				self?.notifyListeners("transaction", data: Self.payload(result), retainUntilConsumed: true)
			}
		}
	}

	deinit {
		updates?.cancel()
	}

	/// The plans by id: the price as the buyer's storefront shows it, and the period in months.
	@objc func products(_ call: CAPPluginCall) {
		let ids = call.getArray("ids", String.self) ?? []
		Task {
			do {
				let found = try await Product.products(for: ids)
				call.resolve([
					"products": found.compactMap { product -> [String: Any]? in
						guard let period = product.subscription?.subscriptionPeriod else { return nil }
						let months: Int
						switch period.unit {
						case .year: months = period.value * 12
						case .month: months = period.value
						default: return nil
						}
						return ["id": product.id, "displayPrice": product.displayPrice, "months": months]
					}
				])
			} catch {
				call.reject("The App Store didn't answer", "unavailable")
			}
		}
	}

	/// Buy a plan, with billing's token. Purchased carries the signed transaction; pending means it
	/// waits for someone's approval and arrives later as a "transaction" event.
	@objc func purchase(_ call: CAPPluginCall) {
		guard let id = call.getString("productId"),
			let tokenText = call.getString("token"),
			let token = UUID(uuidString: tokenText)
		else {
			call.reject("A plan and a token are needed", "bad_request")
			return
		}
		Task {
			do {
				guard let product = try await Product.products(for: [id]).first else {
					call.reject("No such plan", "unavailable")
					return
				}
				switch try await product.purchase(options: [.appAccountToken(token)]) {
				case .success(let result):
					var data = Self.payload(result)
					data["status"] = "purchased"
					call.resolve(data)
				case .pending:
					call.resolve(["status": "pending"])
				case .userCancelled:
					call.resolve(["status": "cancelled"])
				@unknown default:
					call.resolve(["status": "cancelled"])
				}
			} catch {
				call.reject("The purchase didn't go through", "failed")
			}
		}
	}

	/// The subscription this Apple Account has now, if any: its latest transaction, when the
	/// current period ends, whether it renews then, and whether Apple is retrying a failed charge.
	@objc func current(_ call: CAPPluginCall) {
		let ids = Set(call.getArray("ids", String.self) ?? [])
		Task {
			var latest: (VerificationResult<Transaction>, Transaction)?
			for await result in Transaction.currentEntitlements {
				guard case .verified(let tx) = result, ids.contains(tx.productID),
					tx.productType == .autoRenewable, tx.revocationDate == nil
				else { continue }
				if latest == nil || tx.purchaseDate > latest!.1.purchaseDate { latest = (result, tx) }
			}
			guard let (result, tx) = latest else {
				call.resolve([:])
				return
			}
			var data = Self.payload(result)
			data["expires"] = tx.expirationDate.map { $0.timeIntervalSince1970 * 1000 } ?? NSNull()
			var renews = true
			var retrying = false
			if let product = try? await Product.products(for: [tx.productID]).first,
				let statuses = try? await product.subscription?.status
			{
				for status in statuses {
					guard case .verified(let renewal) = status.renewalInfo,
						case .verified(let current) = status.transaction,
						current.originalID == tx.originalID
					else { continue }
					renews = renewal.willAutoRenew
					retrying = status.state == .inBillingRetryPeriod || status.state == .inGracePeriod
				}
			}
			data["renews"] = renews
			data["retrying"] = retrying
			call.resolve(["subscription": data])
		}
	}

	/// Transactions StoreKit still holds because the app never finished them.
	@objc func unfinished(_ call: CAPPluginCall) {
		Task {
			var out: [[String: Any]] = []
			for await result in Transaction.unfinished { out.append(Self.payload(result)) }
			call.resolve(["transactions": out])
		}
	}

	/// Billing has it: StoreKit can stop handing it back.
	@objc func finish(_ call: CAPPluginCall) {
		guard let id = call.getString("id").flatMap(UInt64.init) else {
			call.reject("Which transaction?", "bad_request")
			return
		}
		Task {
			for await result in Transaction.unfinished {
				let tx: Transaction
				switch result {
				case .verified(let t), .unverified(let t, _): tx = t
				}
				if tx.id == id { await tx.finish() }
			}
			call.resolve()
		}
	}

	/// Restore: ask the App Store for this Apple Account's purchases again. May ask to sign in.
	@objc func sync(_ call: CAPPluginCall) {
		Task {
			do {
				try await AppStore.sync()
				call.resolve()
			} catch StoreKitError.userCancelled {
				call.resolve()
			} catch {
				call.reject("The App Store didn't answer", "unavailable")
			}
		}
	}

	/// Apple's own sheet for the subscription, where it's changed or cancelled.
	@objc func manage(_ call: CAPPluginCall) {
		Task { @MainActor in
			guard let scene = self.activeWindowScene() else {
				call.resolve()
				return
			}
			try? await AppStore.showManageSubscriptions(in: scene)
			call.resolve()
		}
	}

	/// What JS gets of a transaction: the signed form billing checks, and its id for finishing it.
	private static func payload(_ result: VerificationResult<Transaction>) -> [String: Any] {
		let tx: Transaction
		switch result {
		case .verified(let t), .unverified(let t, _): tx = t
		}
		return ["jws": result.jwsRepresentation, "id": String(tx.id)]
	}

	private func activeWindowScene() -> UIWindowScene? {
		if let scene = self.bridge?.viewController?.view.window?.windowScene { return scene }
		return UIApplication.shared.connectedScenes
			.compactMap { $0 as? UIWindowScene }
			.first { $0.activationState == .foregroundActive }
	}
}
