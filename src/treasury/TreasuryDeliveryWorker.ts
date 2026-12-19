import crypto from 'node:crypto';

export interface TreasuryDeliveryRequest {
  orderId: string;
  destinationAddress: string;
  amountNanoOnxc: bigint;
}

export interface TreasuryDeliveryResult {
  deliveryId: string;
  orderId: string;
  destinationAddress: string;
  amountNanoOnxc: bigint;
  txHash: string;
  blockHeight: number;
  explorerUrl: string;
  status: 'CONFIRMED';
  confirmedAt: string;
}

/**
 * Vault / HSM ML-DSA-65 Signer boundary.
 * Private keys never enter oenexa-pay application memory.
 */
export interface TreasurySigner {
  getTreasuryAddress(): string;
  signTransfer(params: {
    to: string;
    amountNanoOnxc: bigint;
    nonce: number;
  }): Promise<string>; // returns 0x-prefixed signed raw tx hex
}

export interface OnxNodeRpcAdapter {
  getTransactionCount(address: string): Promise<number>;
  getBalanceNano(address: string): Promise<bigint>;
  sendRawTransaction(rawTxHex: string): Promise<string>;
  getTransactionReceipt(txHash: string): Promise<{ status: string; blockNumber: number } | null>;
}

/**
 * JSON-RPC 2.0 client targeting oenexa-node (:8545 or internal Docker DNS).
 */
export class HttpOnxNodeRpcAdapter implements OnxNodeRpcAdapter {
  private readonly rpcUrl: string;
  private rpcId = 0;

  constructor(rpcUrl = process.env.ONX_NODE_RPC_URL || 'http://oenexa-node:8545') {
    this.rpcUrl = rpcUrl;
  }

  private async call<T>(method: string, params: unknown[]): Promise<T> {
    const res = await fetch(this.rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method, params, id: ++this.rpcId }),
    });
    if (!res.ok) {
      throw new Error(`oenexa-node RPC HTTP ${res.status}`);
    }
    const json = (await res.json()) as { result?: T; error?: { message: string } };
    if (json.error) {
      throw new Error(`oenexa-node RPC error: ${json.error.message}`);
    }
    return json.result as T;
  }

  public async getTransactionCount(address: string): Promise<number> {
    const res = await this.call<any>('onxc_getTransactionCount', [address]);
    if (typeof res === 'object' && res !== null && res.nonce !== undefined) {
      return Number(res.nonce);
    }
    return Number(res ?? 0);
  }

  public async getBalanceNano(address: string): Promise<bigint> {
    const res = await this.call<any>('onxc_getBalance', [address]);
    const raw = typeof res === 'object' && res !== null ? (res.balance_nano_onxc ?? res.balance ?? '0') : res;
    return BigInt(String(raw));
  }

  public async sendRawTransaction(rawTxHex: string): Promise<string> {
    const res = await this.call<any>('onxc_sendRawTransaction', [rawTxHex]);
    return typeof res === 'object' && res !== null && typeof res.tx_hash === 'string'
      ? res.tx_hash
      : String(res);
  }

  public async getTransactionReceipt(
    txHash: string
  ): Promise<{ status: string; blockNumber: number } | null> {
    const res = await this.call<any>('onxc_getTransactionReceipt', [txHash]);
    if (!res) return null;
    const blockNum =
      typeof res.blockNumber === 'string' && res.blockNumber.startsWith('0x')
        ? Number.parseInt(res.blockNumber, 16)
        : Number(res.blockNumber ?? 0);
    return { status: String(res.status ?? '0x0'), blockNumber: blockNum };
  }
}

export class TreasuryDeliveryWorker {
  private readonly signer: TreasurySigner;
  private readonly rpc: OnxNodeRpcAdapter;
  private readonly explorerBaseUrl: string;
  private readonly deliveriesByOrder = new Map<string, TreasuryDeliveryResult>();
  private autoDeliveryEnabled: boolean;

  constructor(params: {
    signer: TreasurySigner;
    rpc: OnxNodeRpcAdapter;
    explorerBaseUrl?: string;
    autoDeliveryEnabled?: boolean;
  }) {
    this.signer = params.signer;
    this.rpc = params.rpc;
    this.explorerBaseUrl = (params.explorerBaseUrl ?? 'https://oenexa.com').replace(/\/+$/, '');
    this.autoDeliveryEnabled =
      params.autoDeliveryEnabled ?? process.env.TREASURY_AUTODELIVERY_ENABLED !== 'false';
  }

  public setAutoDeliveryEnabled(enabled: boolean): void {
    this.autoDeliveryEnabled = enabled;
  }

  public async deliverOnxc(req: TreasuryDeliveryRequest): Promise<TreasuryDeliveryResult> {
    // Idempotent return if already delivered
    const existing = this.deliveriesByOrder.get(req.orderId);
    if (existing) {
      return existing;
    }

    if (!this.autoDeliveryEnabled) {
      throw new Error('TREASURY_AUTODELIVERY_DISABLED: Automatic ONXC treasury payout is paused (kill-switch active).');
    }

    if (req.amountNanoOnxc <= 0n) {
      throw new Error('Treasury delivery amount must be > 0 nano-ONXC.');
    }

    const treasuryAddress = this.signer.getTreasuryAddress();
    const balance = await this.rpc.getBalanceNano(treasuryAddress);
    if (balance < req.amountNanoOnxc) {
      throw new Error(
        `INSUFFICIENT_TREASURY_BALANCE: hot treasury has ${balance.toString()} nano-ONXC, required ${req.amountNanoOnxc.toString()}.`
      );
    }

    const nonce = await this.rpc.getTransactionCount(treasuryAddress);
    const rawTxHex = await this.signer.signTransfer({
      to: req.destinationAddress,
      amountNanoOnxc: req.amountNanoOnxc,
      nonce,
    });

    const txHash = await this.rpc.sendRawTransaction(rawTxHex);
    const receipt = await this.rpc.getTransactionReceipt(txHash);
    if (!receipt || (receipt.status !== '0x1' && receipt.status !== '1' && receipt.status !== 'SUCCESS')) {
      throw new Error(`ONXC treasury transaction '${txHash}' was not confirmed as successful.`);
    }

    const result: TreasuryDeliveryResult = {
      deliveryId: `tdlv_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      orderId: req.orderId,
      destinationAddress: req.destinationAddress,
      amountNanoOnxc: req.amountNanoOnxc,
      txHash,
      blockHeight: receipt.blockNumber,
      explorerUrl: `${this.explorerBaseUrl}/tx/${txHash}`,
      status: 'CONFIRMED',
      confirmedAt: new Date().toISOString(),
    };

    this.deliveriesByOrder.set(req.orderId, result);
    return result;
  }

  public getDeliveryByOrder(orderId: string): TreasuryDeliveryResult | undefined {
    return this.deliveriesByOrder.get(orderId);
  }
}
