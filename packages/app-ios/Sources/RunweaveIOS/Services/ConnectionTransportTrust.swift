import CryptoKit
import Foundation
import Security

/// Scanned on a previously authenticated Mac. This is a route, never a login token.
struct PublicLinkRoute: Codable, Equatable {
  let version: Int
  let origin: String
  let identityId: String
  let tlsSpkiSha256: String
  let lanOrigin: String?

  func includes(_ value: String) -> Bool { value == origin || value == lanOrigin }

  func validate() throws {
    guard version == 1, let address = URLComponents(string: origin),
          address.scheme == "https", address.host?.isEmpty == false,
          address.user == nil, address.password == nil, address.path.isEmpty,
          address.query == nil, address.fragment == nil,
          try APIClient.normalize(origin).absoluteString == origin,
          identityId.count == 64, Data(base64URL: tlsSpkiSha256)?.count == 32
    else { throw ConnectionIdentityFailure.invalidProof }
    if let lanOrigin {
      guard let local = URLComponents(string: lanOrigin), local.scheme == "https",
        local.user == nil, local.password == nil, local.path.isEmpty,
        local.query == nil, local.fragment == nil, let port = local.port, (1...65535).contains(port),
        let host = local.host, host != address.host,
        try APIClient.normalize(lanOrigin).absoluteString == lanOrigin else {
        throw ConnectionIdentityFailure.invalidProof
      }
      let octets = host.split(separator: ".", omittingEmptySubsequences: false).compactMap { UInt8($0) }
      guard octets.count == 4, octets.map({ String($0) }).joined(separator: ".") == host,
        octets[0] == 10 || (octets[0] == 172 && (16...31).contains(octets[1])) ||
        (octets[0] == 192 && octets[1] == 168) else { throw ConnectionIdentityFailure.invalidProof }
    }
  }

  func accepts(_ trust: SecTrust, host: String) -> Bool {
    // Both destinations terminate at the Mac. Even on private IPs require
    // the enrolled DNS name, system trust and the exact same pinned key.
    guard let name = URL(string: origin)?.host?.lowercased(),
          host.lowercased() == name || host == lanOrigin.flatMap({ URL(string: $0)?.host }),
          SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, name as CFString)) == errSecSuccess,
          SecTrustEvaluateWithError(trust, nil),
          let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
          let leaf = chain.first, let key = SecCertificateCopyKey(leaf),
          let spki = Self.publicKeyInfo(key) else { return false }
    return Data(SHA256.hash(data: spki)).base64URL == tlsSpkiSha256
  }

  // SecKey exports X9.63 points or a PKCS#1 RSA public key. Go hashes the
  // full SubjectPublicKeyInfo. Reject unknown algorithms rather than unpin.
  static func publicKeyInfo(_ key: SecKey) -> Data? {
    guard let raw = SecKeyCopyExternalRepresentation(key, nil) as Data?,
          let attrs = SecKeyCopyAttributes(key) as? [String: Any],
          let type = attrs[kSecAttrKeyType as String] as? String else { return nil }
    if type == kSecAttrKeyTypeECSECPrimeRandom as String {
      switch raw.count {
      case 65: return try? P256.Signing.PublicKey(x963Representation: raw).derRepresentation
      case 97: return try? P384.Signing.PublicKey(x963Representation: raw).derRepresentation
      case 133: return try? P521.Signing.PublicKey(x963Representation: raw).derRepresentation
      default: return nil
      }
    }
    guard type == kSecAttrKeyTypeRSA as String, (256...8192).contains(raw.count) else { return nil }
    func wrap(_ tag: UInt8, _ body: Data) -> Data {
      Data([tag, 0x82, UInt8(body.count >> 8), UInt8(body.count & 255)]) + body
    }
    let rsaEncryption = Data([0x30,0x0d,0x06,0x09,0x2a,0x86,0x48,0x86,0xf7,0x0d,0x01,0x01,0x01,0x05,0x00])
    return wrap(0x30, rsaEncryption + wrap(0x03, Data([0]) + raw))
  }
}
