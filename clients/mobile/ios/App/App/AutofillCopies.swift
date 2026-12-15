import Foundation

// The phone's copies of its vaults for the AutoFill extension, one per vault in the App Group, as the
// desktop app keeps them for macOS (docs/macos-credential-provider.md, "Several vaults"). The app
// writes them and the extension reads them. Foundation only, so `pnpm test:appex` checks it; compiled
// into the App AND AutoFillProbe.
enum AutofillCopies {
	/// `autofill/<vaultId>.json` in the group container. Nil for an id that isn't a plain file name:
	/// the app's are UUIDs, and anything else must not be written somewhere unexpected.
	static func url(_ vaultId: String, in group: URL) -> URL? {
		let plain = vaultId.unicodeScalars.allSatisfy {
			CharacterSet.alphanumerics.contains($0) || $0 == "-" || $0 == "_"
		}
		guard plain, !vaultId.isEmpty, vaultId.count <= 128 else { return nil }
		return group.appendingPathComponent("autofill").appendingPathComponent("\(vaultId).json")
	}

	/// Every vault's copy, or until the app writes the first, the single one kept in the defaults.
	static func read(in group: URL, defaults: UserDefaults?) -> [VaultCopy] {
		let copies = readCopies(in: group)
		if !copies.isEmpty { return copies }
		return defaults.flatMap(legacy).map { [$0] } ?? []
	}

	/// The single copy builds before kept in the defaults, as a copy. It doesn't list its passkeys, so
	/// a sign-in naming one may still find it here.
	static func legacy(_ defaults: UserDefaults) -> VaultCopy? {
		func blob(_ key: String) -> [String: String]? {
			defaults.data(forKey: key).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: String] }
		}
		guard let bundle = blob(BrambleVault.bundleKey), let iv = bundle["iv"], let ct = bundle["ciphertext"] else {
			return nil
		}
		let passkeys = blob(BrambleVault.passkeyBundleKey)
		let items = blob(BrambleVault.itemsKey)
		let id = defaults.string(forKey: BrambleVault.bundleVaultKey)
		return VaultCopy(
			iv: iv, ciphertext: ct, vaultId: id?.isEmpty == false ? id : nil,
			vaultName: defaults.string(forKey: BrambleVault.bundleVaultNameKey),
			vaultColor: defaults.string(forKey: BrambleVault.bundleVaultColorKey),
			slot: defaults.data(forKey: BrambleVault.slotKey).flatMap { try? JSONDecoder().decode(SlotPayload.self, from: $0) },
			passkeyIv: passkeys?["iv"], passkeyCiphertext: passkeys?["ciphertext"], passkeyCredentialIds: nil,
			writtenAt: nil, itemsIv: items?["iv"], itemsCiphertext: items?["ciphertext"],
			sealKey: defaults.string(forKey: BrambleVault.sealKeyKey))
	}

	/// What a write changed besides the vault's own copy.
	struct Written: Equatable {
		/// The single copy from before was there, so its untagged suggestions are still in the store.
		var legacyRemoved = false
		/// Vaults whose copies went because the app no longer lists them.
		var pruned: [String] = []
	}

	/// Write `copy` whole, readable by this device's owner only, then drop the single copy from before
	/// and the copies of vaults not in `listed` (none when it is empty).
	static func write(_ copy: VaultCopy, listed: [String], in group: URL, defaults: UserDefaults?) throws -> Written {
		guard let vaultId = copy.vaultId, let url = url(vaultId, in: group) else {
			throw CocoaError(.fileWriteInvalidFileName)
		}
		try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
		try JSONEncoder().encode(copy).write(to: url, options: .atomic)
		var written = Written()
		if let defaults { written.legacyRemoved = removeLegacy(defaults) }
		if !listed.isEmpty {
			for other in readCopies(in: group) {
				guard let id = other.vaultId, id != vaultId, !listed.contains(id), let path = Self.url(id, in: group) else {
					continue
				}
				try? FileManager.default.removeItem(at: path)
				written.pruned.append(id)
			}
		}
		written.pruned.sort()
		return written
	}

	/// Erase a vault's copy, and the single copy from before when it was that vault's.
	static func remove(_ vaultId: String, in group: URL, defaults: UserDefaults?) {
		if let url = url(vaultId, in: group) { try? FileManager.default.removeItem(at: url) }
		if let defaults, defaults.string(forKey: BrambleVault.bundleVaultKey) == vaultId { _ = removeLegacy(defaults) }
	}

	/// Erase every copy, the single one from before, and the vault a sheet unlocked last.
	static func removeAll(in group: URL, defaults: UserDefaults?) {
		try? FileManager.default.removeItem(at: group.appendingPathComponent("autofill"))
		if let defaults {
			_ = removeLegacy(defaults)
			defaults.removeObject(forKey: BrambleVault.openedVaultKey)
		}
	}

	/// The vault renamed or recoloured since its copy was written. Nothing when there is no copy.
	static func rename(_ vaultId: String, name: String?, color: String?, in group: URL) {
		guard let url = url(vaultId, in: group), let data = try? Data(contentsOf: url),
			var copy = try? JSONDecoder().decode(VaultCopy.self, from: data)
		else { return }
		copy.vaultName = name
		copy.vaultColor = color
		try? JSONEncoder().encode(copy).write(to: url, options: .atomic)
	}

	/// Whether the single copy from before was there.
	private static func removeLegacy(_ defaults: UserDefaults) -> Bool {
		let was = defaults.object(forKey: BrambleVault.bundleKey) != nil
			|| defaults.object(forKey: BrambleVault.bundleVaultKey) != nil
		for key in [
			BrambleVault.bundleKey, BrambleVault.slotKey, BrambleVault.passkeyBundleKey, BrambleVault.itemsKey,
			BrambleVault.sealKeyKey, BrambleVault.bundleVaultKey, BrambleVault.bundleVaultColorKey,
			BrambleVault.bundleVaultNameKey,
		] {
			defaults.removeObject(forKey: key)
		}
		return was
	}

	/// A suggestion's record identifier, carrying its vault so the sheet knows which copy to open.
	static func tag(_ vaultId: String, _ id: String) -> String { "\(vaultId):\(id)" }

	/// Whether a record identifier is one of `vaultId`'s. The colon keeps `v1` off `v10`'s.
	static func isTagged(_ recordIdentifier: String, for vaultId: String) -> Bool {
		recordIdentifier.hasPrefix("\(vaultId):")
	}

	enum StoreOp { case write, prune, delete }

	/// What reading the store back gave: nothing below iOS 17.4, or no answer in time.
	enum Read { case unsupported, slow, got }

	enum Plan: Equatable { case replaceAll, removeTaggedThenSave, saveOnly, removeTagged, clearAll, nothing }

	/// Only what was read back says which suggestions are another vault's, so without it nothing but
	/// this vault's own goes: a slow store skips removal rather than wiping every vault's. Unless some
	/// must go (`othersGo`: suggestions are off, or a vault is pruned; or a vault is deleted): then
	/// every other vault's go too, and come back when each is next opened.
	static func plan(_ op: StoreOp, _ read: Read, othersGo: Bool = false) -> Plan {
		switch (op, read) {
		case (.write, .got): return .removeTaggedThenSave
		case (.write, .slow): return othersGo ? .replaceAll : .saveOnly
		case (.write, .unsupported): return .replaceAll
		case (.prune, .got), (.delete, .got): return .removeTagged
		// Below 17.4 the store holds the last vault's only: the deleted one's, never a pruned one's.
		case (.delete, .unsupported), (.delete, .slow): return .clearAll
		// A slow prune follows a write that replaced.
		case (.prune, .unsupported), (.prune, .slow): return .nothing
		}
	}
}
