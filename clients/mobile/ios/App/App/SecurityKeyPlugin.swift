import AuthenticationServices
import Capacitor
import CryptoKit
import UIKit

// Security keys over NFC and USB-C, through AuthenticationServices (iOS 26.4+ hands an app a
// security key's PRF result). iOS asks for the key's PIN in its own sheet, so `support` answers
// "system" and the screens show no PIN field. Bytes cross as base64; refusals carry the codes
// core's native-security-key.ts reads. See docs/security-keys-mobile.md, section 3.
@objc(SecurityKeyPlugin)
public class SecurityKeyPlugin: CAPPlugin, CAPBridgedPlugin {
	public let identifier = "SecurityKeyPlugin"
	public let jsName = "SecurityKey"
	public let pluginMethods: [CAPPluginMethod] = [
		CAPPluginMethod(name: "support", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "present", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "create", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "get", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
	]

	/// The request in flight, main thread only. One at a time, each with a fresh controller.
	private var pending: AnyObject?

	@objc func support(_ call: CAPPluginCall) {
		if #available(iOS 26.4, *) {
			call.resolve(["value": "system"])
		} else {
			call.resolve(["value": "none"])
		}
	}

	/// iOS says nothing about a key until its sheet finds one.
	@objc func present(_ call: CAPPluginCall) {
		call.resolve(["value": false])
	}

	@objc func create(_ call: CAPPluginCall) {
		guard #available(iOS 26.4, *) else { return call.reject("Security keys need iOS 26.4.") }
		guard let rpId = call.getString("rpId"),
			let userName = call.getString("userName"),
			let userId = data(call.getString("userIdB64")),
			let salt = data(call.getString("saltB64"))
		else { return call.reject("A security key request was missing a field.") }
		let exclude = (call.getArray("excludeB64") as? [String] ?? []).compactMap { data($0) }

		let provider = ASAuthorizationSecurityKeyPublicKeyCredentialProvider(relyingPartyIdentifier: rpId)
		let request = provider.createCredentialRegistrationRequest(
			challenge: Self.random(32), displayName: userName, name: userName, userID: userId)
		request.credentialParameters = [ASAuthorizationPublicKeyCredentialParameters(algorithm: .ES256)]
		request.userVerificationPreference = .required
		request.residentKeyPreference = .discouraged
		request.attestationPreference = .none
		request.prf = .inputValues(.saltInput1(salt))
		request.excludedCredentials = exclude.map(Self.descriptor)
		start(call, request)
	}

	@objc func get(_ call: CAPPluginCall) {
		guard #available(iOS 26.4, *) else { return call.reject("Security keys need iOS 26.4.") }
		guard let rpId = call.getString("rpId"), let salt = data(call.getString("saltB64")) else {
			return call.reject("A security key request was missing a field.")
		}
		var salts: [Data: ASAuthorizationPublicKeyCredentialPRFAssertionInput.InputValues] = [:]
		var allowed: [Data] = []
		for entry in call.getArray("allow") as? [[String: Any]] ?? [] {
			guard let id = data(entry["credentialIdB64"] as? String) else { continue }
			allowed.append(id)
			salts[id] = .saltInput1(data(entry["saltB64"] as? String) ?? salt)
		}

		let provider = ASAuthorizationSecurityKeyPublicKeyCredentialProvider(relyingPartyIdentifier: rpId)
		let request = provider.createCredentialAssertionRequest(challenge: Self.random(32))
		request.allowedCredentials = allowed.map(Self.descriptor)
		request.userVerificationPreference = Self.uvPreference(call.getString("userVerification"))
		// Each slot's own salt, so several keys still cost one sheet.
		request.prf = .inputValues(.saltInput1(salt), perCredentialInputValues: salts.isEmpty ? nil : salts)
		start(call, request)
	}

	@objc func cancel(_ call: CAPPluginCall) {
		DispatchQueue.main.async {
			if #available(iOS 26.4, *), let request = self.pending as? Request {
				request.controller.cancel()
			}
			call.resolve()
		}
	}

	@available(iOS 26.4, *)
	private func start(_ call: CAPPluginCall, _ request: ASAuthorizationRequest) {
		DispatchQueue.main.async {
			guard self.pending == nil else {
				return call.reject("Another security key request is still open.", "Busy")
			}
			let anchor = self.bridge?.viewController?.view.window ?? ASPresentationAnchor()
			// A fresh controller every time: iOS can get stuck refusing a right PIN for the rest of a
			// controller's life. See docs/security-keys-mobile.md, "The PIN incorrect loop".
			let pending = Request(call: call, request: request, anchor: anchor) {
				self.pending = nil
			}
			self.pending = pending
			pending.controller.performRequests()
		}
	}

	@available(iOS 26.4, *)
	private static func descriptor(_ id: Data) -> ASAuthorizationSecurityKeyPublicKeyCredentialDescriptor {
		ASAuthorizationSecurityKeyPublicKeyCredentialDescriptor(
			credentialID: id, transports: ASAuthorizationSecurityKeyPublicKeyCredentialDescriptor.Transport.allSupported)
	}

	@available(iOS 26.4, *)
	private static func uvPreference(_ value: String?) -> ASAuthorizationPublicKeyCredentialUserVerificationPreference {
		switch value {
		case "required": .required
		case "discouraged": .discouraged
		default: .preferred
		}
	}

	private func data(_ base64: String?) -> Data? {
		base64.flatMap { Data(base64Encoded: $0) }
	}

	private static func random(_ count: Int) -> Data {
		Data(SymmetricKey(size: SymmetricKeySize(bitCount: count * 8)).withUnsafeBytes { Data($0) })
	}
}

/// One sheet, start to finish: it answers its call once and then lets the plugin go on.
@available(iOS 26.4, *)
private final class Request: NSObject, ASAuthorizationControllerDelegate,
	ASAuthorizationControllerPresentationContextProviding
{
	let controller: ASAuthorizationController
	private let call: CAPPluginCall
	private let anchor: ASPresentationAnchor
	private let done: () -> Void

	init(call: CAPPluginCall, request: ASAuthorizationRequest, anchor: ASPresentationAnchor, done: @escaping () -> Void) {
		self.call = call
		self.anchor = anchor
		self.done = done
		controller = ASAuthorizationController(authorizationRequests: [request])
		super.init()
		controller.delegate = self
		controller.presentationContextProvider = self
	}

	func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor { anchor }

	func authorizationController(
		controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization
	) {
		defer { done() }
		switch authorization.credential {
		case let made as ASAuthorizationSecurityKeyPublicKeyCredentialRegistration:
			let flags = made.rawAttestationObject.flatMap(authenticatorFlags)
			// A secret is only worth handing back with the flags that say it was the PIN-gated one;
			// without them core reads the key again, which reports its own flags.
			let first = flags == nil ? nil : made.prf?.first.map(bytes)
			call.resolve([
				"rawIdB64": made.credentialID.base64EncodedString(),
				"prfEnabled": made.prf.map { $0.isSupported as Any } ?? NSNull(),
				"prfFirstB64": first?.base64EncodedString() ?? NSNull(),
				"uv": flags.map { $0 & 0x04 != 0 } ?? false,
			])
		case let got as ASAuthorizationSecurityKeyPublicKeyCredentialAssertion:
			let data = got.rawAuthenticatorData ?? Data()
			let flags = data.count > 32 ? data[data.startIndex + 32] : 0
			call.resolve([
				"rawIdB64": got.credentialID.base64EncodedString(),
				"prfFirstB64": got.prf.map { bytes($0.first).base64EncodedString() } ?? NSNull(),
				"uv": flags & 0x04 != 0,
			])
		default:
			call.reject("iOS answered with something other than a security key.")
		}
	}

	func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
		defer { done() }
		let ns = error as NSError
		guard ns.domain == ASAuthorizationError.errorDomain else {
			return call.reject(ns.localizedDescription)
		}
		switch ns.code {
		case ASAuthorizationError.canceled.rawValue:
			call.reject("The request was cancelled.", "NotAllowedError")
		case ASAuthorizationError.matchedExcludedCredential.rawValue:
			call.reject("This key is already added.", "AlreadyAdded")
		case ASAuthorizationError.failed.rawValue:
			// Most often the app isn't associated with the rpID's site: the entitlement or that site's
			// apple-app-site-association file broke.
			NSLog("[SecurityKey] request failed: %@ %d %@", ns.domain, ns.code, ns.userInfo)
			call.reject("Bramble can't use security keys right now. (\(ns.code))")
		default:
			call.reject("The security key request failed. (\(ns.domain) \(ns.code))")
		}
	}
}

@available(iOS 26.4, *)
private func bytes(_ key: SymmetricKey) -> Data { key.withUnsafeBytes { Data($0) } }

/// The authenticator data's flags byte, from an attestation object with format "none": the CBOR map
/// { "fmt", "attStmt", "authData" }, where authData is a byte string. Nil if it isn't shaped so.
func authenticatorFlags(_ attestation: Data) -> UInt8? {
	let bytes = [UInt8](attestation)
	let key: [UInt8] = [0x68] + Array("authData".utf8)
	guard let at = bytes.indices.first(where: { bytes[$0...].starts(with: key) }) else { return nil }
	var i = at + key.count
	guard i < bytes.count else { return nil }
	let head = bytes[i]
	i += 1
	let length: Int
	switch head {
	case 0x58:
		guard i < bytes.count else { return nil }
		length = Int(bytes[i])
		i += 1
	case 0x59:
		guard i + 1 < bytes.count else { return nil }
		length = Int(bytes[i]) << 8 | Int(bytes[i + 1])
		i += 2
	default:
		return nil
	}
	guard length > 32, i + length <= bytes.count else { return nil }
	return bytes[i + 32]
}
