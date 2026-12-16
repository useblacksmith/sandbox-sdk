import { BlacksmithError } from "../errors.js";
import type { Page } from "../resources.js";

/** What one list request returns: the records, and where the next request starts. */
export interface ListResponse<T> {
  items: T[];
  nextCursor?: string;
}

class ListPage<T> implements Page<T> {
  readonly items: T[];
  readonly nextCursor?: string;

  constructor(
    response: ListResponse<T>,
    private readonly fetchPage: (cursor: string) => Promise<ListResponse<T>>,
  ) {
    this.items = response.items;
    if (response.nextCursor !== undefined) this.nextCursor = response.nextCursor;
  }

  hasNextPage(): boolean {
    return this.nextCursor !== undefined;
  }

  async getNextPage(): Promise<Page<T>> {
    if (this.nextCursor === undefined) {
      throw new BlacksmithError("this is the last page; check hasNextPage() before getNextPage()");
    }
    return new ListPage(await this.fetchPage(this.nextCursor), this.fetchPage);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    let page: Page<T> = this;
    for (;;) {
      yield* page.items;
      if (!page.hasNextPage()) return;
      page = await page.getNextPage();
    }
  }
}

/**
 * What `list()` returns. Awaiting it and iterating it read the same first page, which is
 * requested once, when either first happens.
 */
export class PagePromise<T> extends Promise<Page<T>> implements AsyncIterable<T> {
  private first: Promise<Page<T>> | undefined;

  constructor(private readonly fetchPage: (cursor?: string) => Promise<ListResponse<T>>) {
    super(() => {});
  }

  // `then` on the first page builds its result with this constructor, which takes an executor.
  static override get [Symbol.species](): PromiseConstructor {
    return Promise;
  }

  private firstPage(): Promise<Page<T>> {
    this.first ??= this.fetchPage().then((response) => new ListPage(response, this.fetchPage));
    return this.first;
  }

  override then<R1 = Page<T>, R2 = never>(
    onfulfilled?: ((page: Page<T>) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    return this.firstPage().then(onfulfilled, onrejected);
  }

  override catch<R = never>(
    onrejected?: ((reason: unknown) => R | PromiseLike<R>) | null,
  ): Promise<Page<T> | R> {
    return this.firstPage().catch(onrejected);
  }

  override finally(onfinally?: (() => void) | null): Promise<Page<T>> {
    return this.firstPage().finally(onfinally);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    yield* await this.firstPage();
  }
}
