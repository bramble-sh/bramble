// The phone's copy per vault, as the app writes them and the iOS extension reads them: run with
// `pnpm test:appex` in clients/desktop.
import Foundation

@main
struct AutofillCopiesTests {
	static var failures = 0

	static func check(_ ok: Bool, _ what: String, line: Int = #line) {
		if !ok {
			failures += 1
			print("FAIL line \(line): \(what)")
		}
	}

	static func copy(_ id: String, name: String? = nil, written: Double = 1) -> VaultCopy {
		VaultCopy(
			iv: "I-\(id)", ciphertext: "C-\(id)", vaultId: id, vaultName: name, vaultColor: nil, slot: nil,
			passkeyIv: nil, passkeyCiphertext: nil, passkeyCredentialIds: [], writtenAt: written,
			itemsIv: "II", itemsCiphertext: "IC", sealKey: "K-\(id)")
	}

	static func ids(_ copies: [VaultCopy]) -> [String] { copies.compactMap(\.vaultId).sorted() }

	static func main() {
		let group = FileManager.default.temporaryDirectory.appendingPathComponent("copies-\(UUID().uuidString)")
		let suite = "copies-test-\(UUID().uuidString)"
		let defaults = UserDefaults(suiteName: suite)!
		defer {
			try? FileManager.default.removeItem(at: group)
			defaults.removePersistentDomain(forName: suite)
		}

		// A copy's file is named for its vault, and only a plain id makes one.
		check(AutofillCopies.url("9F1C-a_b", in: group)?.lastPathComponent == "9F1C-a_b.json", "a plain id")
		for bad in ["", "../x", "a/b", "a:b", "a.json"] {
			check(AutofillCopies.url(bad, in: group) == nil, "no file for \(bad)")
		}

		// Until the app writes a copy, the single one from before is read from the defaults.
		check(AutofillCopies.read(in: group, defaults: defaults).isEmpty, "nothing yet")
		let blob = { (iv: String) in try! JSONSerialization.data(withJSONObject: ["iv": iv, "ciphertext": "C"]) }
		defaults.set(blob("old"), forKey: BrambleVault.bundleKey)
		defaults.set(blob("pk"), forKey: BrambleVault.passkeyBundleKey)
		defaults.set("v1", forKey: BrambleVault.bundleVaultKey)
		defaults.set("sky", forKey: BrambleVault.bundleVaultColorKey)
		defaults.set("SEAL", forKey: BrambleVault.sealKeyKey)
		let slot = #"{"saltB64":"s","slotIdB64":"i","verifierB64":"v","wrapIvB64":"w","wrappedVekB64":"k","magicVersionB64":"m"}"#
		defaults.set(Data(slot.utf8), forKey: BrambleVault.slotKey)
		let old = AutofillCopies.read(in: group, defaults: defaults)
		check(old.count == 1 && old.first?.iv == "old" && old.first?.vaultId == "v1", "the single copy from before")
		check(old.first?.vaultColor == "sky" && old.first?.sealKey == "SEAL", "its colour and seal key")
		check(old.first?.slot?.saltB64 == "s" && old.first?.passkeyIv == "pk", "its slot and passkeys")
		check(old.first?.passkeyCredentialIds == nil, "it doesn't list its passkeys")

		// The first write replaces it, and says so: its suggestions were untagged.
		var written = try! AutofillCopies.write(copy("v1", name: "Personal"), listed: ["v1", "v2"], in: group, defaults: defaults)
		check(written == AutofillCopies.Written(legacyRemoved: true, pruned: []), "the old copy went: \(written)")
		check(defaults.object(forKey: BrambleVault.bundleKey) == nil, "its blob is gone")
		check(defaults.object(forKey: BrambleVault.sealKeyKey) == nil, "its seal key is gone")
		check(defaults.object(forKey: BrambleVault.bundleVaultKey) == nil, "its vault is gone")
		let first = AutofillCopies.read(in: group, defaults: defaults)
		check(ids(first) == ["v1"] && first.first?.vaultName == "Personal", "the new copy")
		check(first.first?.itemsIv == "II" && first.first?.sealKey == "K-v1", "with Insert's items and the seal key")

		// Each vault keeps its own copy; a write prunes the vaults the app no longer lists.
		written = try! AutofillCopies.write(copy("v2"), listed: ["v1", "v2"], in: group, defaults: defaults)
		check(written == AutofillCopies.Written(), "nothing else changed: \(written)")
		check(ids(AutofillCopies.read(in: group, defaults: defaults)) == ["v1", "v2"], "two copies")
		written = try! AutofillCopies.write(copy("v3"), listed: [], in: group, defaults: defaults)
		check(written.pruned.isEmpty, "no list prunes nothing")
		written = try! AutofillCopies.write(copy("v1", written: 2), listed: ["v1"], in: group, defaults: defaults)
		check(written.pruned == ["v2", "v3"], "the unlisted went: \(written.pruned)")
		check(ids(AutofillCopies.read(in: group, defaults: defaults)) == ["v1"], "one copy left")

		// A rename or recolour reaches the copy without rewriting what it holds.
		AutofillCopies.rename("v1", name: "Family", color: "leaf", in: group)
		let renamed = AutofillCopies.read(in: group, defaults: defaults).first
		check(renamed?.vaultName == "Family" && renamed?.vaultColor == "leaf", "renamed")
		check(renamed?.ciphertext == "C-v1" && renamed?.writtenAt == 2, "the rest as it was")
		AutofillCopies.rename("gone", name: "X", color: nil, in: group)
		check(AutofillCopies.url("gone", in: group).map { FileManager.default.fileExists(atPath: $0.path) } == false, "no copy made")

		// Deleting a vault takes its copy only, and the old single copy only when it was that vault's.
		_ = try! AutofillCopies.write(copy("v2"), listed: [], in: group, defaults: defaults)
		defaults.set(blob("old"), forKey: BrambleVault.bundleKey)
		defaults.set("v9", forKey: BrambleVault.bundleVaultKey)
		AutofillCopies.remove("v2", in: group, defaults: defaults)
		check(ids(AutofillCopies.read(in: group, defaults: defaults)) == ["v1"], "v2's copy went")
		check(defaults.object(forKey: BrambleVault.bundleKey) != nil, "another vault's old copy stays")
		AutofillCopies.remove("v9", in: group, defaults: defaults)
		check(defaults.object(forKey: BrambleVault.bundleKey) == nil, "its own old copy goes")
		AutofillCopies.removeAll(in: group, defaults: defaults)
		check(AutofillCopies.read(in: group, defaults: defaults).isEmpty, "every copy went")

		// Suggestions carry their vault; the colon keeps one vault's off another's.
		check(AutofillCopies.tag("v1", "e1") == "v1:e1", "tagged")
		check(untag(AutofillCopies.tag("v1", "e1")) == ("v1", "e1"), "and read back")
		check(AutofillCopies.isTagged("v1:e1", for: "v1"), "v1's")
		check(!AutofillCopies.isTagged("v10:e1", for: "v1"), "not v10's")
		check(!AutofillCopies.isTagged("e1", for: "v1"), "not an untagged one")

		// Without the store read back, nothing but this vault's own suggestions go.
		typealias P = AutofillCopies.Plan
		check(AutofillCopies.plan(.write, .got) == P.removeTaggedThenSave, "write, read back")
		check(AutofillCopies.plan(.write, .slow) == P.saveOnly, "write, slow")
		check(AutofillCopies.plan(.write, .unsupported) == P.replaceAll, "write, before 17.4")
		check(AutofillCopies.plan(.prune, .got) == P.removeTagged, "prune, read back")
		check(AutofillCopies.plan(.delete, .got) == P.removeTagged, "delete, read back")
		check(AutofillCopies.plan(.delete, .unsupported) == P.clearAll, "delete, before 17.4")
		check(AutofillCopies.plan(.prune, .unsupported) == P.nothing, "prune, before 17.4")
		check(AutofillCopies.plan(.prune, .slow) == P.nothing, "prune, slow: the write before it replaced")
		// When suggestions must go (switched off, a hidden vault's, a deleted vault's), a slow read
		// takes every vault's rather than leave them.
		check(AutofillCopies.plan(.write, .slow, othersGo: true) == P.replaceAll, "write, slow, others' to go")
		check(AutofillCopies.plan(.write, .got, othersGo: true) == P.removeTaggedThenSave, "write, read back, others' to go")
		check(AutofillCopies.plan(.delete, .slow) == P.clearAll, "delete, slow")

		if failures > 0 {
			print("\(failures) failure(s)")
			exit(1)
		}
		print("AutofillCopiesTests: all passed")
	}
}
