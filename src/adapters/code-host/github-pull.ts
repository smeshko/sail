// GitHub's pull request in the port's words, and the hidden marker that keeps a pull request's ticket key in its body
// (DECISIONS D9): GitHub has no field for it, and a later read must give it back.
import { PortError } from '../../ports/errors';
import type { PullRequest, PullRequestDetails, Review } from '../../ports/types';

/** The fields of GitHub's pull request the adapter reads. */
export interface GitHubPull {
  readonly number: number;
  readonly html_url: string;
  readonly title: string;
  readonly state: string;
  readonly merged_at?: string | null;
  readonly merge_commit_sha?: string | null;
  readonly draft?: boolean | null;
  readonly body?: string | null;
  /** Null for a fork that was deleted: GitHub keeps no repository for its head. */
  readonly head: { readonly ref: string; readonly sha: string; readonly repo?: { readonly full_name: string } | null };
  readonly base: { readonly ref: string; readonly sha?: string };
  readonly labels?: readonly { readonly name: string }[];
  readonly user?: { readonly login: string } | null;
}

/** The fields of a conversation comment the adapter reads. */
export interface GitHubComment {
  readonly id: number;
  readonly body?: string | null;
  readonly user?: { readonly login: string } | null;
  readonly created_at?: string;
}

/** The fields of a review comment, on a line of the change, the adapter reads. `line` is null once it is outdated. */
export interface GitHubReviewComment extends GitHubComment {
  readonly path: string;
  readonly line?: number | null;
}

/** The fields of a review the adapter reads. */
export interface GitHubReview {
  readonly id: number;
  readonly body?: string | null;
  readonly user?: { readonly login: string } | null;
  readonly state: string;
  readonly submitted_at?: string | null;
}

/** GitHub's review states in the port's words: an unknown one reads as a comment, the state that asks nothing. */
const REVIEW_STATES: Readonly<Record<string, Review['state']>> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes_requested',
  COMMENTED: 'commented',
  DISMISSED: 'dismissed',
  PENDING: 'pending',
};

/** Whether the pull request's head lives outside `repository` (`owner/name`): a deleted fork's head has no repository. */
export function isFork(node: GitHubPull, repository: string): boolean {
  const name = node.head.repo?.full_name;
  return name === undefined || name.toLowerCase() !== repository.toLowerCase();
}

/** A ticket key the marker can hold: nothing that could close the comment. */
const KEY = /^[A-Za-z][A-Za-z0-9_]*-[0-9]+$/;

const MARKER = /<!-- sail:ticket ([A-Za-z][A-Za-z0-9_]*-[0-9]+) -->/g;

/** `body` with the ticket marker on a line of its own after it, or `body` as it is without a key. */
export function withTicketMarker(body: string, ticketKey: string | undefined): string {
  if (ticketKey === undefined) return body;
  if (!KEY.test(ticketKey)) {
    throw new PortError('codeHost', 'openPullRequest', 'invalid', `${JSON.stringify(ticketKey)} is not a ticket key`);
  }
  return `${body}\n\n<!-- sail:ticket ${ticketKey} -->`;
}

/** The ticket key of the body's last marker, or undefined when it has none. */
export function ticketKeyOf(body: string | null | undefined): string | undefined {
  return [...(body ?? '').matchAll(MARKER)].at(-1)?.[1];
}

/** `next`, with the ticket marker of the `current` body put back when `next` lacks it, so the pull request's ticket stays. */
export function keepTicketMarker(current: string | null | undefined, next: string): string {
  const key = ticketKeyOf(current);
  return key === undefined || ticketKeyOf(next) === key ? next : withTicketMarker(next, key);
}

export function toPullRequest(node: GitHubPull): PullRequest {
  const ticketKey = ticketKeyOf(node.body);
  return {
    number: node.number,
    url: node.html_url,
    title: node.title,
    base: node.base.ref,
    head: node.head.ref,
    headSha: node.head.sha,
    draft: node.draft === true,
    state: node.merged_at ? 'merged' : node.state === 'open' ? 'open' : 'closed',
    labels: (node.labels ?? []).map((label) => label.name),
    ...(ticketKey === undefined ? {} : { ticketKey }),
    raw: node,
  };
}

/**
 * The pull request with its details: its body, author, base sha, whether it is a fork, its conversation comments, its
 * review comments and its reviews, each in the order GitHub lists them, oldest first.
 */
export function toPullRequestDetails(
  node: GitHubPull,
  comments: readonly GitHubComment[],
  repository: string,
  reviewComments: readonly GitHubReviewComment[],
  reviews: readonly GitHubReview[],
): PullRequestDetails {
  return {
    ...toPullRequest(node),
    body: node.body ?? '',
    author: node.user?.login ?? '',
    baseSha: node.base.sha ?? '',
    fork: isFork(node, repository),
    comments: comments.map((comment) => ({
      author: comment.user?.login ?? '',
      body: comment.body ?? '',
      ...(comment.created_at === undefined ? {} : { createdAt: comment.created_at }),
    })),
    reviewComments: reviewComments.map((comment) => ({
      author: comment.user?.login ?? '',
      body: comment.body ?? '',
      path: comment.path,
      ...(typeof comment.line === 'number' ? { line: comment.line } : {}),
      ...(comment.created_at === undefined ? {} : { createdAt: comment.created_at }),
    })),
    reviews: reviews.map((review) => ({
      author: review.user?.login ?? '',
      state: REVIEW_STATES[review.state] ?? 'commented',
      body: review.body ?? '',
      ...(typeof review.submitted_at === 'string' ? { submittedAt: review.submitted_at } : {}),
    })),
    raw: { pull: node, comments, reviewComments, reviews },
  };
}
