import { readEnvString, resolveSupervisorFlag, type CliContext } from './args.ts';

export async function handleInbox(ctx: CliContext): Promise<number> {
  const { cmd, parsed, home, env, stdout, stderr, deps } = ctx;
  const sub = parsed.positionals[1];
  if (sub !== 'serve' && sub !== 'send' && sub !== 'list') {
    stderr.write('solosteward inbox: subcommand must be send, list, or serve\n');
    return 2;
  }
  if (parsed.positionals.length > 2) {
    stderr.write(`solosteward inbox ${sub}: unexpected positional argument "${parsed.positionals[2]}"\n`);
    return 2;
  }

  if (sub === 'serve') {
    const supFlag = await resolveSupervisorFlag(parsed.values.supervisor, cmd, stderr);
    if (!supFlag.ok) return supFlag.code;
    let host = '127.0.0.1';
    if (parsed.values.host !== undefined) {
      const rawHost = parsed.values.host.trim();
      if (!rawHost) {
        stderr.write('solosteward inbox serve: --host must not be empty\n');
        return 2;
      }
      host = rawHost;
    }
    let port = 0;
    if (parsed.values.port !== undefined) {
      const rawPort = parsed.values.port.trim();
      const parsedPort = /^\d+$/.test(rawPort) ? Number(rawPort) : Number.NaN;
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        stderr.write(`solosteward inbox serve: invalid --port "${parsed.values.port}"\n`);
        return 2;
      }
      port = parsedPort;
    }
    const rawSecret = parsed.values.secret;
    let sharedSecret: string | undefined;
    if (rawSecret === undefined || rawSecret === 'env') {
      sharedSecret = readEnvString(env, 'SOLOSTEWARD_INBOX_SECRET', 'ROUNDTABLE_INBOX_SECRET') || undefined;
    } else {
      const trimmedSecret = rawSecret.trim();
      if (!trimmedSecret) {
        stderr.write('solosteward inbox serve: --secret must not be empty\n');
        return 2;
      }
      sharedSecret = trimmedSecret;
    }

    const { startInboundWebhookServer } = await import('../inbox-ingest.ts');
    const server = await startInboundWebhookServer({
      home,
      ...(supFlag.supervisor ? { supervisor: supFlag.supervisor } : {}),
      host,
      port,
      ['secret']: sharedSecret,
      now: deps.now,
    });
    stdout.write(`solosteward inbox: listening on ${server.url}\n`);
    try {
      await deps.onInboxServerReady?.(server);
      if (deps.runOnce) return 0;
      if (!deps.abortSignal?.aborted) {
        await new Promise<void>((resolveWait) => {
          const onStop = () => {
            process.off('SIGINT', onStop);
            process.off('SIGTERM', onStop);
            deps.abortSignal?.removeEventListener('abort', onStop);
            resolveWait();
          };
          process.once('SIGINT', onStop);
          process.once('SIGTERM', onStop);
          deps.abortSignal?.addEventListener('abort', onStop, { once: true });
        });
      }
      return 0;
    } finally {
      await server.close();
    }
  }
  if (sub === 'send') {
    const supFlag = await resolveSupervisorFlag(parsed.values.supervisor, cmd, stderr);
    if (!supFlag.ok) return supFlag.code;
    const text = parsed.values.text?.trim() ?? '';
    if (!text) {
      stderr.write('solosteward inbox send: --text is required\n');
      return 2;
    }
    const optionalSendFlags = [
      ['channel', parsed.values.channel],
      ['sender', parsed.values.sender],
      ['external-id', parsed.values['external-id']],
      ['slug', parsed.values.slug],
    ] as const;
    for (const [flag, value] of optionalSendFlags) {
      if (value !== undefined && !value.trim()) {
        stderr.write(`solosteward inbox send: --${flag} must not be empty\n`);
        return 2;
      }
    }
    let issue: number | undefined;
    if (parsed.values.issue !== undefined) {
      const rawIssue = parsed.values.issue.trim();
      if (!/^\d+$/.test(rawIssue)) {
        stderr.write('solosteward inbox send: --issue must be a non-negative integer\n');
        return 2;
      }
      issue = Number(rawIssue);
      if (!Number.isSafeInteger(issue)) {
        stderr.write('solosteward inbox send: --issue must be a non-negative integer\n');
        return 2;
      }
    }
    const { ingestInboundMessage } = await import('../inbox-ingest.ts');
    const result = ingestInboundMessage(
      home,
      {
        text,
        channel: parsed.values.channel,
        sender: parsed.values.sender,
        externalId: parsed.values['external-id'],
        issue,
        slug: parsed.values.slug,
        ...(supFlag.supervisor ? { supervisor: supFlag.supervisor } : {}),
      },
      { now: deps.now, ...(supFlag.supervisor ? { supervisor: supFlag.supervisor } : {}) },
    );
    if (parsed.values.json) {
      stdout.write(`${JSON.stringify({ ...result.notice, deduplicated: result.deduplicated })}\n`);
    } else {
      const source = [result.notice.channel, result.notice.sender].filter(Boolean).join(':');
      const sourceLabel = source ? ` [${source}]` : '';
      const state = result.deduplicated ? 'deduplicated' : 'enqueued';
      stdout.write(`${result.notice.id} (${state})${sourceLabel} ${result.notice.reason ?? ''}\n`);
    }
    return 0;
  }
  if (sub === 'list') {
    const supFlag = await resolveSupervisorFlag(parsed.values.supervisor, cmd, stderr);
    if (!supFlag.ok) return supFlag.code;
    const { openSupervisorInbox } = await import('../supervisor-inbox.ts');
    const inbox = openSupervisorInbox(home, {
      now: deps.now,
      ...(supFlag.supervisor ? { supervisor: supFlag.supervisor } : {}),
    });
    const entries = inbox.list(parsed.values.pending ? { status: 'pending' } : {});
    if (parsed.values.json) {
      stdout.write(`${JSON.stringify(entries)}\n`);
      return 0;
    }
    if (!entries.length) {
      stdout.write('inbox: empty\n');
      return 0;
    }
    for (const entry of entries) {
      const source = [entry.channel, entry.sender].filter(Boolean).join(':');
      const sourceLabel = source ? ` [${source}]` : '';
      const body = entry.reason ?? entry.title ?? '';
      stdout.write(`${entry.id} ${entry.status} ${entry.kind}${sourceLabel} #${entry.issue} ${body}`.trimEnd() + '\n');
    }
    return 0;
  }
}

export async function handleOutbox(ctx: CliContext): Promise<number> {
  const { cmd, parsed, home, env, stdout, stderr, deps } = ctx;
  const sub = parsed.positionals[1];
  if (sub !== 'list' && sub !== 'flush') {
    stderr.write('solosteward outbox: subcommand must be list or flush\n');
    return 2;
  }
  if (parsed.positionals.length > 2) {
    stderr.write(`solosteward outbox ${sub}: unexpected positional argument "${parsed.positionals[2]}"\n`);
    return 2;
  }

  const supFlag = await resolveSupervisorFlag(parsed.values.supervisor, cmd, stderr);
  if (!supFlag.ok) return supFlag.code;

  let channel: string | undefined;
  if (parsed.values.channel !== undefined) {
    channel = parsed.values.channel.trim();
    if (!channel) {
      stderr.write(`solosteward outbox ${sub}: --channel must not be empty\n`);
      return 2;
    }
  }

  const { loadWebhookAdapters, openOutbox, outboxPath } = await import('../outbox.ts');
  const outbox = openOutbox(outboxPath(home, supFlag.supervisor), {
    now: deps.now,
    ...(supFlag.supervisor ? { supervisor: supFlag.supervisor } : {}),
  });

  if (sub === 'list') {
    let status: 'pending' | 'delivered' | 'dead_letter' | undefined;
    if (typeof parsed.values.status === 'string') {
      const rawStatus = parsed.values.status.trim();
      if (rawStatus !== 'pending' && rawStatus !== 'delivered' && rawStatus !== 'dead_letter') {
        stderr.write(
          `solosteward outbox list: invalid --status "${parsed.values.status}" (expected pending, delivered, or dead_letter)\n`,
        );
        return 2;
      }
      status = rawStatus;
    }

    const entries = outbox.list({
      ...(status ? { status } : {}),
      ...(channel ? { channel } : {}),
    });
    if (parsed.values.json) {
      stdout.write(`${JSON.stringify(entries)}\n`);
      return 0;
    }
    if (!entries.length) {
      stdout.write('outbox: empty\n');
      return 0;
    }
    for (const entry of entries) {
      const errorLabel = entry.lastError ? ` error=${entry.lastError}` : '';
      stdout.write(
        `${entry.id} ${entry.status} [${entry.channel}] ${entry.kind} attempts=${entry.attempts}${errorLabel}\n`,
      );
    }
    return 0;
  }

  if (parsed.values.status !== undefined) {
    stderr.write('solosteward outbox flush: --status is not supported for flush\n');
    return 2;
  }

  const adapters = await loadWebhookAdapters(home, env, {
    fetch: deps.fetch,
    ...(supFlag.supervisor ? { supervisor: supFlag.supervisor } : {}),
  });
  const resolvedAdapters: Record<string, (typeof adapters)[string]> = Object.assign(
    Object.create(null),
    adapters,
  );
  if (Object.hasOwn(adapters, 'default') && adapters.default) {
    for (const entry of outbox.pending(channel)) {
      if (!Object.hasOwn(resolvedAdapters, entry.channel)) {
        resolvedAdapters[entry.channel] = adapters.default;
      }
    }
  }
  const result = await outbox.flush(resolvedAdapters, {
    now: deps.now,
    ...(channel ? { channel } : {}),
  });
  if (parsed.values.json) {
    stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  }
  stdout.write(
    `outbox flush: delivered=${result.delivered.length} retried=${result.retried.length} dead_lettered=${result.deadLettered.length} skipped=${result.skipped.length}\n`,
  );
  return 0;
}
