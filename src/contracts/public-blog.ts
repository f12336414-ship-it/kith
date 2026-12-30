// Match the entire raw string before parsing. No URL normalization, query, fragment or credentials.
export const PUBLIC_BLOG_URL = /^https:\/\/(?:juejin\.cn\/(?:user|post)\/\d{1,24}|blog\.csdn\.net\/[A-Za-z0-9_-]{1,64}\/article\/details\/\d{1,24}|www\.cnblogs\.com\/[A-Za-z0-9_-]{1,64}\/p\/\d{1,24}(?:\.html)?)$/;
