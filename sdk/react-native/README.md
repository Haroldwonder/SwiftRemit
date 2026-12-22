# SwiftRemit React Native SDK

React Native wrapper around the core SwiftRemit TypeScript SDK.

## Install

```bash
npm install @swiftremit/react-native-sdk @swiftremit/sdk @stellar/stellar-sdk
```

## Usage

```ts
import { SwiftRemitClient } from "@swiftremit/react-native-sdk";
```

Provide a `SwiftRemitSigner` implementation (expo-secure-store, react-native-keychain,
WalletConnect, …) so any wallet can be plugged in without changing call sites.

See the [SDK README](../README.md) for the full API reference.
