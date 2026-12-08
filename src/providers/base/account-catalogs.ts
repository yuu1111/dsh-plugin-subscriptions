import type { CatalogPersistence } from "./catalog-cache.js";
import { ModelCatalogCache } from "./catalog-cache.js";

/**
 * 既定アカウントと他アカウントのモデルカタログ管理の依存
 */
export interface AccountCatalogOptions {
	catalogStore?: CatalogPersistence | undefined;

	accountCatalogStore?: ((account: string) => CatalogPersistence) | undefined;

	onCatalogChanged?: (() => void) | undefined;

	defaultAccount: () => Promise<string | undefined>;
}

/**
 * 既定アカウントのカタログと、他アカウントのメモリ上のカタログをまとめて持つ
 */
export class AccountCatalogSet {
	private readonly catalog: ModelCatalogCache;
	private readonly accountCatalogs = new Map<string, ModelCatalogCache>();
	private accountCatalogsInvalidated = false;
	private readonly invalidatedAccounts = new Set<string>();
	private catalogOwner: string | undefined;

	constructor(private readonly options: AccountCatalogOptions) {
		this.catalog = new ModelCatalogCache(
			options.catalogStore,
			undefined,
			options.onCatalogChanged,
		);
	}

	async lastKnown(account?: string) {
		return account === undefined ||
			account === (await this.options.defaultAccount())
			? this.catalog.lastKnown()
			: this.accountCatalogs.get(account)?.lastKnown();
	}

	clear(account?: string): void {
		if (account === undefined) {
			this.accountCatalogsInvalidated = true;
			this.invalidatedAccounts.clear();
		} else {
			this.invalidatedAccounts.add(account);
		}
		if (account === undefined) {
			for (const cache of this.accountCatalogs.values()) {
				cache.invalidate();
			}
			this.accountCatalogs.clear();
		} else {
			this.accountCatalogs.get(account)?.invalidate();
			this.accountCatalogs.delete(account);
		}
		if (
			account === undefined ||
			this.catalogOwner === account ||
			this.catalogOwner === undefined
		) {
			this.catalogOwner = undefined;
			this.catalog.invalidate();
		}
	}

	async catalogFor(account?: string): Promise<ModelCatalogCache> {
		const defaultKey = await this.options.defaultAccount();
		const key = account ?? defaultKey;
		if (key === undefined || key === defaultKey) {
			if (this.catalogOwner !== undefined && this.catalogOwner !== defaultKey) {
				this.catalog.invalidate();
			}
			this.catalogOwner = defaultKey;
			return this.catalog;
		}
		let cache = this.accountCatalogs.get(key);
		if (cache === undefined) {
			cache = new ModelCatalogCache(
				this.options.accountCatalogStore?.(key),
				undefined,
				this.options.onCatalogChanged,
			);
			const invalidated = this.invalidatedAccounts.delete(key);
			if (this.accountCatalogsInvalidated || invalidated) {
				cache.invalidate();
			}
			this.accountCatalogs.set(key, cache);
		}
		return cache;
	}
}
