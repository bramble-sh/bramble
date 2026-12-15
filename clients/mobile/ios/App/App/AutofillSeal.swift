import CryptoKit
import Foundation

// Sealing a pending login to the open vault while the vault is locked (docs/ios-generate-save-insert.md).
// The app publishes a public key with each bundle; the extension seals to it with HPKE over X-Wing
// (ML-KEM-768 + X25519). The private key's seed is HKDF over the VEK, so nothing but the VEK opens a
// record, and there is no private key to store. Whichever side next holds the VEK turns sealed records
// back into ordinary VEK records. Compiled into the App AND AutoFillProbe.
@available(iOS 26.0, macOS 26.0, *)
enum AutofillSeal {
	typealias Record = AppGroupHandoff.Record

	private static let suite = HPKE.Ciphersuite.XWingMLKEM768X25519_SHA256_AES_GCM_256
	private static let info = Data("bramble pending login v1".utf8)

	static func privateKey(vek: Data) throws -> XWingMLKEM768X25519.PrivateKey {
		let seed = HKDF<SHA256>.deriveKey(
			inputKeyMaterial: SymmetricKey(data: vek), salt: Data("bramble autofill seal".utf8),
			info: Data("x-wing v1".utf8), outputByteCount: 32)
		return try XWingMLKEM768X25519.PrivateKey(seedRepresentation: seed.withUnsafeBytes { Data($0) }, publicKey: nil)
	}

	static func publicKey(vek: Data) throws -> Data {
		try privateKey(vek: vek).publicKey.rawRepresentation
	}

	/// A queue record holding `plaintext` for whoever holds the VEK behind `publicKey`. Its "iv" is
	/// only a name, so the queue's remove-by-iv treats it like any other record. A login names its
	/// `vault` in the clear (waiting).
	static func seal(_ plaintext: Data, to publicKey: Data, vault: String? = nil) throws -> Record {
		let key = try XWingMLKEM768X25519.PublicKey(rawRepresentation: publicKey)
		var sender = try HPKE.Sender(recipientKey: key, ciphersuite: suite, info: info)
		let sealed = try sender.seal(plaintext)
		var record = [
			"iv": UUID().uuidString, "sealedKey": sender.encapsulatedKey.base64EncodedString(),
			"sealed": sealed.base64EncodedString(),
		]
		if let vault { record["vault"] = vault }
		return record
	}

	/// The vaults a sealed login waits for: a save in another vault tells each to drop it.
	static func waiting(_ records: [Record]) -> Set<String> {
		Set(records.filter(isSealed).compactMap { $0["vault"] })
	}

	/// A note for the vault behind `publicKey` to drop its sealed login for `url` with `password`: the
	/// person saved it to another vault, after it was sealed here when filled.
	static func drop(url: String, password: String, to publicKey: Data) throws -> Record {
		let note = try JSONSerialization.data(withJSONObject: ["drop": url, "password": password], options: .sortedKeys)
		return try seal(note, to: publicKey)
	}

	static func isSealed(_ record: Record) -> Bool { record["sealed"] != nil }

	/// The plaintext, or nil when `key` isn't the one the record was sealed for.
	static func open(_ record: Record, with key: XWingMLKEM768X25519.PrivateKey) -> Data? {
		guard let enc = record["sealedKey"].flatMap({ Data(base64Encoded: $0) }),
			let sealed = record["sealed"].flatMap({ Data(base64Encoded: $0) }),
			var recipient = try? HPKE.Recipient(privateKey: key, ciphersuite: suite, info: info, encapsulatedKey: enc)
		else { return nil }
		return try? recipient.open(sealed)
	}

	/// `records` with every sealed one `key` opens replaced by what `encrypt` makes of its text (a VEK
	/// record). One it can't open, or can't re-encrypt, stays as it was. A drop note it opens goes,
	/// with the sealed login it names.
	static func unsealed(
		_ records: [Record], key: XWingMLKEM768X25519.PrivateKey, encrypt: (String) -> Record?
	) -> [Record] {
		let texts = records.map { record in
			isSealed(record) ? open(record, with: key).flatMap { String(data: $0, encoding: .utf8) } : nil
		}
		let fields = texts.map { text in
			text.flatMap { (try? JSONSerialization.jsonObject(with: Data($0.utf8))) as? [String: Any] }
		}
		let drops = fields.compactMap { d in
			(d?["drop"] as? String).map { (url: $0, password: d?["password"] as? String) }
		}
		return zip(records, zip(texts, fields)).compactMap { record, opened in
			let (text, d) = opened
			guard let text else { return record }
			if d?["drop"] != nil { return nil }
			if let url = d?["url"] as? String, let password = d?["password"] as? String,
				drops.contains(where: { $0.url == url && $0.password == password })
			{
				return nil
			}
			return encrypt(text) ?? record
		}
	}

	/// Turn the pending-login queue's sealed records that this VEK opens into VEK records, in place.
	static func unsealQueue(vek: Data, encrypt: (String) -> Record?) {
		guard AppGroupHandoff.peek(.logins).contains(where: isSealed), let key = try? privateKey(vek: vek) else { return }
		AppGroupHandoff.rewrite(.logins) { unsealed($0, key: key, encrypt: encrypt) }
	}
}
