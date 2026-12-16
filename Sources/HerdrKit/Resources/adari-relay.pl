# adari-relay.pl: Adari's single-process relay (docs/relay.md).
# Forwards Herdr socket requests/streams, answers ping, reads/watches files and
# git metadata strictly inside $HOME. Core Perl 5.34+, one IO::Select loop.
use strict;
use warnings;
use IO::Socket::UNIX;
use IO::Select;
use MIME::Base64 qw(encode_base64);
use Cwd qw(realpath);
use POSIX qw(EAGAIN EINTR ENOENT ELOOP EACCES EPERM);
use Fcntl qw(F_GETFL F_SETFL O_NONBLOCK O_RDONLY O_NOFOLLOW);
use Socket qw(MSG_PEEK);
use Time::HiRes qw(time);
use Encode qw(decode encode);

my $HAS_GZIP = eval { require Compress::Zlib; 1 } ? 1 : 0;

my $JSON_CLASS =
  eval { require Cpanel::JSON::XS; 'Cpanel::JSON::XS' }
  || eval { require JSON::XS; 'JSON::XS' }
  || do { require JSON::PP; 'JSON::PP' };

my $SOCKET      = $ARGV[0] // '';
my $MAX_LINE    = 1 << 20;     # a client line
my $MAX_REPLY   = 16 << 20;    # a Herdr reply or event line
my $MAX_READ    = 4 << 20;     # file bytes covered by one read frame
my $READ_SLICE  = 512 << 10;   # file bytes read per select tick for large reads
my $CHUNK       = 256 << 10;   # file bytes covered by one grew frame
my $MIN_OMIT    = 256;         # the smallest "omit" a read or watch takes
my $GZIP_MIN    = 4096;        # minimum kept bytes before gzip compression
my $BACK        = 64;          # file bytes before a run that "omit" checks for a JSON escape
my $GAP         = 0.05;        # frames of one watch are at least this far apart
my $TICK        = 0.05;        # watched files are checked this often
my $EXPIRE      = 300;         # seconds before an unanswered request is retired
my $MAX_REQS    = 256;         # open requests
my $MAX_STREAMS = 32;          # open streams
my $MAX_WATCHES     = 64;          # watches
my $MAX_GIT_WATCHES = 32;          # git repository watches
my $MAX_READS       = 64;          # concurrent large reads
my $COMPACT     = 65536;       # consumed prefix before compacting line buffers
my $HIGH        = 8 << 20;     # queued output above this pauses Herdr reads and watches
my $HARD        = 64 << 20;    # queued output above this ends the relay

my $O_DIR = eval { Fcntl::O_DIRECTORY() } || 0;
my $BASE_DH;
my $CAN_FCHDIR = ((sysopen($BASE_DH, '.', O_RDONLY | O_NONBLOCK | $O_DIR)
                   || sysopen($BASE_DH, '/', O_RDONLY | O_NONBLOCK | $O_DIR))
                  && chdir($BASE_DH)) ? 1 : 0;

my $json        = $JSON_CLASS->new->utf8->canonical;
my $json_nonref = $JSON_CLASS->new->utf8->allow_nonref;
my $JSON_TRUE   = $json_nonref->decode('true');
my $HOME  = $ENV{HOME} // '';
my $RHOME = $HOME ne '' ? realpath($HOME) : undef;

my $hsel = IO::Select->new;            # every Herdr connection, to read
my $wsel = IO::Select->new;            # Herdr connections with a request still to write
my (%conn, %req, %stream, %watch, %git_watch);  # by socket; by request id; by stream id; by watch id; by git watch id
my (%read_job, @read_q);               # active sliced large reads: by id; round-robin queue
my $nreq = 0;
my @oq;                         # queued output: whole frames, in order
my ($ooff, $oqbytes) = (0, 0);  # written bytes of the first; bytes queued

sub quit { exit 0 }
# SIGPIPE is ignored so a Herdr socket closing under a write fails only that
# request; a closed stdout is noticed by the hangup check or a failed write.
$SIG{HUP} = $SIG{TERM} = $SIG{INT} = \&quit;
$SIG{PIPE} = 'IGNORE';
binmode STDIN;
binmode STDOUT;
fcntl(STDOUT, F_SETFL, (fcntl(STDOUT, F_GETFL, 0) || 0) | O_NONBLOCK);

# The client side of stdout closing shows as stdout turning readable (a pipe's
# write end, or EOF on a socket). Watched only when stdout is a pipe or a
# socket of its own: a socket shared with stdin ends as stdin's EOF.
my @si = stat STDIN;
my @so = stat STDOUT;
my $out_watch = (-p STDOUT || -S STDOUT) && !(@si && $si[0] == $so[0] && $si[1] == $so[1]);

# The one writer: whole frames go on the queue and leave it in order, only when
# select says stdout can take more, so lines never interleave and a client
# that stops reading never blocks the loop.
sub emit {
  push @oq, $_[0];
  $oqbytes += length $_[0];
  return unless $oqbytes > $HARD;
  printf STDERR "adari-relay: over %d MiB of output queued, exiting\n", $HARD >> 20;
  quit();
}
sub frame { emit($json->encode($_[0]) . "\n") }
sub fail  { frame({relay => 'error', id => $_[0], code => $_[1], detail => $_[2]}) }

sub drain {
  while (@oq) {
    my $n = syswrite(STDOUT, $oq[0], length($oq[0]) - $ooff, $ooff);
    if (!defined $n) { return if $! == EAGAIN || $! == EINTR; quit() }
    $ooff += $n;
    $oqbytes -= $n;
    next if $ooff < length $oq[0];
    shift @oq;
    $ooff = 0;
  }
}

sub stdout_hangup {
  return quit() unless -S STDOUT;
  my $got = recv(STDOUT, my $b, 1, MSG_PEEK);
  if (defined $got) { return quit() unless length $b; $out_watch = 0; return }   # data: not ours to read
  quit() unless $! == EAGAIN || $! == EINTR;
}

# stdin ended: hand over what is queued (up to half a second), then go.
sub last_words {
  my $end = time + 0.5;
  my $s = IO::Select->new(\*STDOUT);
  while (@oq && (my $left = $end - time) > 0) { drain() if $s->can_write($left) }
  quit();
}

# ---- Herdr connections: one per request, one per stream ----

sub open_herdr {
  my ($id, $line, $kind) = @_;
  return fail($id, 'socket_missing', "no Herdr socket at '$SOCKET'")
    unless $SOCKET ne '';
  if (!-S $SOCKET) {
    return fail($id, 'socket_failed', "permission denied accessing '$SOCKET': $!")
      if $! == EACCES || $! == EPERM;
    return fail($id, 'socket_missing', "no Herdr socket at '$SOCKET'");
  }
  my $s = IO::Socket::UNIX->new(Type => SOCK_STREAM(), Peer => $SOCKET)
    or return fail($id, 'socket_failed', "connect: $!");
  $s->blocking(0);
  my $c = {sock => $s, id => $id, kind => $kind, out => "$line\n", outoff => 0, in => '', inoff => 0, inscan => 0, t0 => time};
  $conn{$s} = $c;
  if ($kind eq 'stream') { $stream{$id} = $c } else { $req{$id} = $c; $nreq++ }
  $hsel->add($s);
  $wsel->add($s);
}

# Closes a connection; a stream the client did not close reports `ended`.
sub finish {
  my ($c, $quiet) = @_;
  my $s = $c->{sock};
  return unless $conn{$s};
  $hsel->remove($s);
  $wsel->remove($s);
  delete $conn{$s};
  close $s;
  my $by = $c->{kind} eq 'stream' ? \%stream : \%req;
  delete $by->{$c->{id}} if ($by->{$c->{id}} // 0) == $c;
  if ($c->{kind} eq 'req') { $nreq--; return }
  frame({relay => 'ended', id => $c->{id}}) unless $quiet;
}

sub herdr_writable {
  my $c = shift;
  my $n = syswrite($c->{sock}, $c->{out}, length($c->{out}) - $c->{outoff}, $c->{outoff});
  if (defined $n) {
    $c->{outoff} += $n;
    if ($c->{outoff} >= length $c->{out}) {
      $c->{out} = '';
      $c->{outoff} = 0;
      $wsel->remove($c->{sock});
    }
  } elsif ($! != EAGAIN && $! != EINTR) {
    fail($c->{id}, 'socket_failed', "write: $!");
    finish($c);
  }
}

# One whole line from Herdr; returns 1 when the connection is done.
sub herdr_line {
  my ($c, $line) = @_;
  if (length $line > $MAX_REPLY) {
    fail($c->{id}, 'too_large', 'a Herdr line over 16 MiB');
    finish($c);
    return 1;
  }
  return 0 unless length $line;
  if ($c->{kind} eq 'req') { emit("$line\n"); finish($c); return 1 }
  frame({relay => 'event', id => $c->{id}, data => decode('UTF-8', $line)});
  return 0;
}

sub herdr_readable {
  my $c = shift;
  my $n = sysread($c->{sock}, my $buf, 1 << 16);
  if (!defined $n) {
    return if $! == EAGAIN || $! == EINTR;
    fail($c->{id}, 'socket_failed', "read: $!");
    return finish($c);
  }
  if ($n == 0) {   # Herdr closed: a last unterminated line still counts
    my $rem = length($c->{in}) - $c->{inoff};
    return if $rem > 0 && herdr_line($c, substr($c->{in}, $c->{inoff}));
    fail($c->{id}, 'socket_failed', 'Herdr closed without a reply') if $c->{kind} eq 'req';
    return finish($c);
  }
  $c->{in} .= $buf;
  while ((my $i = index($c->{in}, "\n", $c->{inscan})) >= 0) {
    my $line = substr($c->{in}, $c->{inoff}, $i - $c->{inoff});
    $c->{inoff} = $i + 1;
    $c->{inscan} = $c->{inoff};
    return if herdr_line($c, $line);
  }
  $c->{inscan} = length $c->{in};
  if ($c->{inoff} >= length $c->{in}) {
    $c->{in} = '';
    $c->{inoff} = 0;
    $c->{inscan} = 0;
  } elsif ($c->{inoff} >= $COMPACT) {
    $c->{in} = substr($c->{in}, $c->{inoff});
    $c->{inscan} -= $c->{inoff};
    $c->{inoff} = 0;
  }
  if (length($c->{in}) - $c->{inoff} > $MAX_REPLY) {
    fail($c->{id}, 'too_large', 'a Herdr line over 16 MiB');
    finish($c);
  }
}

# ---- Files: read and watch, regular files inside $HOME only ----

# Returns (real path, undef, dev, ino), or (undef, 'gone' or 'refused_path').
sub resolve {
  my $p = shift;
  return (undef, 'refused_path') unless defined $p && !ref $p && length $p && defined $RHOME;
  $p = "$HOME/" . substr($p, 2) if substr($p, 0, 2) eq '~/';
  $p = "$HOME/$p" unless substr($p, 0, 1) eq '/';
  my $r = realpath($p);
  my $inside = defined $r ? index($r, "$RHOME/") == 0
                          : index($p, "$HOME/") == 0 && $p !~ m{/\.\.(/|$)};
  return (undef, 'refused_path') unless $inside;
  my @st = defined $r ? stat $r : ();
  return (undef, 'gone') unless @st;
  return (undef, 'refused_path') unless -f _;
  return ($r, undef, @st[0, 1]);
}

# Opens a path read-only once it is validated: no last symlink followed, no
# wait on a FIFO, and the open descriptor must be the very regular file the
# validation saw (same device and inode), so a file or folder swapped in
# between is refused. Returns (handle, [stat], real path) or (undef, why, detail).
sub open_checked {
  my ($r, $why, @want) = resolve(shift);
  return (undef, $why, 'not a regular file inside $HOME') unless defined $r;
  # relay-test: barrier
  sysopen(my $fh, $r, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
    or return (undef, $! == ENOENT ? 'gone' : $! == ELOOP ? 'refused_path' : 'io', "open: $!");
  my @st = stat $fh;
  return (undef, 'refused_path', 'the file changed while it was opened')
    unless @st && -f _ && $st[0] == $want[0] && $st[1] == $want[1];
  return ($fh, \@st, $r);
}

sub whole { defined $_[0] && !ref $_[0] && $_[0] =~ /^\d+$/ }

# A failed open answers gone or an error, for read and for a new watch.
sub refuse { $_[1] eq 'gone' ? frame({relay => 'gone', id => $_[0]}) : fail(@_) }

# "omit" and "tail" (contract v1.2) take ASCII digits only, no sign, point or
# trailing newline; offset and max keep whole() above, as in v1.1.
sub digits { defined $_[0] && !ref $_[0] && $_[0] =~ /\A[0-9]+\z/ }

# A frame's "omit": absent or null is none; anything but a whole number of at
# least $MIN_OMIT is a bad frame.
sub bad_omit { defined $_[0] && !(digits($_[0]) && $_[0] >= $MIN_OMIT) }

# True when the run at $_[1] in $_[0] (offset $_[2], prefix $_[3]) begins inside a JSON escape.
sub in_escape {
  my ($p, $at) = @_[1, 2];
  return 0 if $p && substr($_[0], $p - 1, 1) ne '\\';
  my $s = $p >= $BACK ? substr($_[0], $p - $BACK, $BACK) : substr($_[3] . substr($_[0], 0, $p), -$BACK);
  my $whole = $at + $p == length $s;
  $s =~ s/u[0-9A-Fa-f]{0,3}\z//;
  my $n = length $s;
  $s =~ s/\\+\z//;
  $n -= length $s;
  return $n % 2 || ($n && !length $s && !$whole);
}

# Strips base64-alphabet runs >= $_[2] bytes (skipping JSON escapes), returning (kept, [[off, len], ...]).
sub omit_runs {
  my ($at, $k) = @_[1, 2];
  (my $m = $_[0]) =~ tr{A-Za-z0-9+/=}{\0}c;
  my ($p, $from, $kept, @om) = (0, 0, '');
  while ($p + $MIN_OMIT <= length $m) {
    my $q = rindex($m, "\0", $p + $MIN_OMIT - 1);
    if ($q >= $p) { $p = $q + 1; next }
    pos($m) = $p;
    $m =~ /\G[^\0]+/g;
    my $e = pos $m;
    if ($e - $p >= $k && !in_escape($_[0], $p, $at, $_[3])) {
      $kept .= substr($_[0], $from, $p - $from);
      push @om, [$at + $p, $e - $p];
      $from = $e;
    }
    $p = $e;
  }
  return ($kept . substr($_[0], $from), \@om);
}

sub cancel_read {
  my $id = shift;
  my $j = delete $read_job{$id} or return;
  close $j->{fh} if $j->{fh};
}

sub encode_data {
  my ($r, $data, $want_gzip) = @_;
  if ($want_gzip && $HAS_GZIP && length($data) > $GZIP_MIN) {
    my $gz = Compress::Zlib::memGzip($data);
    if (defined $gz && length($gz) < length($data)) {
      $r->{encoding} = 'gzip';
      $r->{data} = encode_base64($gz, '');
      return;
    }
  }
  $r->{data} = encode_base64($data, '');
}

sub finish_read {
  my $j = shift;
  delete $read_job{$j->{id}};
  close $j->{fh} if $j->{fh};
  my %r = (relay => 'read', id => $j->{id}, size => $j->{size}, ino => $j->{ino}, offset => $j->{off});
  my $data = $j->{data};
  ($data, $r{omitted}) = omit_runs($data, $j->{off}, $j->{omit}, $j->{before}) if defined $j->{omit};
  encode_data(\%r, $data, $j->{gzip});
  frame(\%r);
}

sub step_read {
  while (@read_q) {
    my $j = shift @read_q;
    next unless $read_job{$j->{id}} && $read_job{$j->{id}} == $j;
    my $need = $j->{back} + ($j->{want} - $j->{got});
    my $ask = $need > $READ_SLICE ? $READ_SLICE : $need;
    my $n = sysread($j->{fh}, my $chunk, $ask);
    if (!defined $n) {
      if ($! == EAGAIN || $! == EINTR) { push @read_q, $j; return }
      delete $read_job{$j->{id}};
      close $j->{fh} if $j->{fh};
      return fail($j->{id}, 'io', "read: $!");
    }
    if ($n > 0) {
      if ($j->{back} > 0) {
        my $take = $n < $j->{back} ? $n : $j->{back};
        $j->{before} .= substr($chunk, 0, $take, '');
        $j->{back} -= $take;
      }
      if (length $chunk) {
        $j->{data} .= $chunk;
        $j->{got} += length $chunk;
      }
    }
    if ($n == 0 || $j->{got} >= $j->{want}) {
      finish_read($j);
    } else {
      push @read_q, $j;
    }
    return;
  }
}

# "tail":M reads from max(0, size - M), max defaulting to M; "omit":K leaves
# the long base64 runs out (omit_runs) and lists them in "omitted".
sub do_read {
  my ($id, $f) = @_;
  my ($tail, $k) = @$f{qw(tail omit)};
  my $want_gzip = $f->{gzip} ? 1 : 0;
  if (defined $tail) {
    return fail($id, 'bad_frame', 'tail and offset do not go together') if defined $f->{offset};
    return fail($id, 'bad_frame', 'tail is a whole number') unless digits($tail);
  }
  return fail($id, 'bad_frame', "omit is a whole number of at least $MIN_OMIT") if bad_omit($k);
  my ($off, $max) = ($f->{offset} // 0, $f->{max} // $tail // $MAX_READ);
  return fail($id, 'bad_frame', 'offset and max are whole numbers') unless whole($off) && whole($max);
  my ($fh, $st, $detail) = open_checked($f->{path});
  return refuse($id, $st, $detail) unless $fh;
  $off = $st->[7] > $tail ? $st->[7] - $tail : 0 if defined $tail;
  my $want = ($off < $st->[7] && $max > 0) ? ($max > $MAX_READ ? $MAX_READ : $max) : 0;
  if ($want > $READ_SLICE && $st->[7] - $off > $READ_SLICE) {
    if ($read_job{$id}) { close $fh; return fail($id, 'bad_frame', 'this read id is in use') }
    if (keys %read_job >= $MAX_READS) { close $fh; return fail($id, 'limit', "$MAX_READS reads open") }
    my $back = defined $k ? ($off < $BACK ? $off : $BACK) : 0;
    unless (sysseek($fh, $off - $back, 0)) {
      close $fh;
      return fail($id, 'io', "read: $!");
    }
    my $j = {id => $id, fh => $fh, size => $st->[7], ino => $st->[1], off => $off + 0,
             want => $want, back => $back, omit => $k, gzip => $want_gzip, before => '', data => '', got => 0};
    $read_job{$id} = $j;
    push @read_q, $j;
    return;
  }
  my ($data, $before) = ('', '');
  if ($want > 0) {
    my $back = defined $k ? ($off < $BACK ? $off : $BACK) : 0;   # with omit, the bytes before too
    sysseek($fh, $off - $back, 0) && defined sysread($fh, $data, $back + $want)
      or return fail($id, 'io', "read: $!");
    $before = substr($data, 0, $back, '');
  }
  my %r = (relay => 'read', id => $id, size => $st->[7], ino => $st->[1], offset => $off + 0);
  ($data, $r{omitted}) = omit_runs($data, $off + 0, $k, $before) if defined $k;
  encode_data(\%r, $data, $want_gzip);
  frame(\%r);
}

my %LOCATE_ROOTS = map { $_ => 1 } qw(
  .claude .claude-seats .codex .grok .cursor .pi .omp .gemini .copilot .factory
);
my $MAX_LOCATE_PATTERNS = 8;
my $MAX_LOCATE_DEPTH    = 8;
my $MAX_LOCATE_LIMIT    = 64;
my $MAX_LOCATE_VISITS   = 8192;
my $MAX_LOCATE_MATCHES  = 512;

sub seg_regex {
  my $seg = shift;
  my @parts = split /\*/, $seg, -1;
  my $re = join('.*', map { quotemeta $_ } @parts);
  return qr/\A$re\z/;
}

sub do_locate {
  my ($id, $f) = @_;
  return fail($id, 'refused_path', 'no home directory') unless defined $RHOME && $HOME =~ m{\A/};
  my $pats = $f->{patterns};
  return fail($id, 'bad_frame', 'patterns must be a non-empty array')
    unless ref $pats eq 'ARRAY' && @$pats >= 1 && @$pats <= $MAX_LOCATE_PATTERNS;
  my $limit = $f->{limit};
  if (defined $limit) {
    return fail($id, 'bad_frame', "limit is a whole number from 1 to $MAX_LOCATE_LIMIT")
      unless digits($limit) && $limit >= 1 && $limit <= $MAX_LOCATE_LIMIT;
    $limit += 0;
  } else {
    $limit = 16;
  }
  my @compiled;
  for my $pat (@$pats) {
    return fail($id, 'bad_frame', 'each pattern must be an array of segments')
      unless ref $pat eq 'ARRAY' && @$pat >= 2 && @$pat <= $MAX_LOCATE_DEPTH;
    my @segs;
    for my $idx (0 .. $#$pat) {
      my $seg = $pat->[$idx];
      return fail($id, 'bad_frame', 'pattern segment must be a non-empty string')
        unless defined $seg && !ref $seg && length($seg) >= 1 && length($seg) <= 255;
      my $bseg = encode('UTF-8', $seg);
      return fail($id, 'refused_path', 'invalid segment')
        if $bseg eq '.' || $bseg eq '..' || $bseg =~ m{[/\x00-\x1f\x7f]} || length($bseg) > 255;
      if ($idx == 0) {
        return fail($id, 'refused_path', 'disallowed locate root') unless $LOCATE_ROOTS{$bseg};
      }
      my $stars = () = $bseg =~ /\*/g;
      return fail($id, 'bad_frame', 'too many wildcards in segment') if $stars > 2;
      push @segs, (index($bseg, '*') >= 0 ? [1, seg_regex($bseg), substr($bseg, 0, 1) eq '.'] : [0, $bseg, 0]);
    }
    push @compiled, \@segs;
  }

  my (%seen_path, @found);
  my $visits = 0;
  for my $pat (@compiled) {
    $visits++;
    return fail($id, 'incomplete', 'locate budget exceeded') if $visits >= $MAX_LOCATE_VISITS;
    my $root_seg  = $pat->[0][1];
    my $root_disp = "$HOME/$root_seg";
    my $root_real = realpath($root_disp);
    next unless defined $root_real && index($root_real, "$RHOME/") == 0;
    my @rst = stat $root_real;
    next unless @rst && -d _;
    my %seen_dir;
    my @dirs = ([$root_real, $root_disp]);
    my $last = $#$pat;
    for my $depth (1 .. $last) {
      my ($is_glob, $matcher, $dot_ok) = @{$pat->[$depth]};
      my @next;
      for my $pair (@dirs) {
        my ($rdir, $ddir) = @$pair;
        my @entries;
        if (!$is_glob) {
          $visits++;
          return fail($id, 'incomplete', 'locate budget exceeded') if $visits >= $MAX_LOCATE_VISITS;
          @entries = ($matcher);
        } else {
          opendir(my $dh, $rdir) or next;
          while (defined(my $name = readdir $dh)) {
            next if $name eq '.' || $name eq '..';
            $visits++;
            if ($visits >= $MAX_LOCATE_VISITS) {
              closedir $dh;
              return fail($id, 'incomplete', 'locate budget exceeded');
            }
            next if !$dot_ok && substr($name, 0, 1) eq '.';
            push @entries, $name if $name =~ $matcher;
          }
          closedir $dh;
        }
        for my $name (@entries) {
          my $rcand = "$rdir/$name";
          my $dcand = "$ddir/$name";
          if ($depth < $last) {
            my $rd = realpath($rcand);
            next unless defined $rd && index($rd, "$root_real/") == 0;
            my @dst = stat $rd;
            next unless @dst && -d _;
            next if $seen_dir{"$depth:$dst[0]:$dst[1]"}++;
            push @next, [$rd, $dcand];
          } else {
            next if $seen_path{$dcand};
            my $rf = realpath($rcand);
            next unless defined $rf && index($rf, "$root_real/") == 0;
            my @fst = Time::HiRes::stat($rf);
            next unless @fst && -f _;
            return fail($id, 'incomplete', 'locate budget exceeded') if @found >= $MAX_LOCATE_MATCHES;
            $seen_path{$dcand} = 1;
            push @found, {
              path => decode('UTF-8', $dcand), mtime => int($fst[9]),
              size => $fst[7] + 0, ino => $fst[1] + 0, dev => $fst[0] + 0, _mt => $fst[9],
            };
          }
        }
      }
      @dirs = @next;
      last unless @dirs;
    }
  }
  @found = sort { $b->{_mt} <=> $a->{_mt} || $a->{path} cmp $b->{path} } @found;
  my $truncated = @found > $limit;
  splice(@found, $limit) if $truncated;
  delete $_->{_mt} for @found;
  my %res = (relay => 'locate', id => $id, matches => \@found);
  $res{truncated} = $JSON_TRUE if $truncated;
  frame(\%res);
}

sub do_watch {
  my ($id, $f) = @_;
  my ($off, $k) = ($f->{offset} // 0, $f->{omit});
  my $want_gzip = $f->{gzip} ? 1 : 0;
  return fail($id, 'bad_frame', 'offset is a whole number') unless whole($off);
  return fail($id, 'bad_frame', "omit is a whole number of at least $MIN_OMIT") if bad_omit($k);
  return fail($id, 'bad_frame', 'this watch id is in use') if $watch{$id};
  return fail($id, 'limit', "$MAX_WATCHES watches open") if keys %watch >= $MAX_WATCHES;
  my ($fh, $st, $r) = open_checked($f->{path});
  return refuse($id, $st, $r) unless $fh;
  $watch{$id} = {id => $id, path => $r, fh => $fh, ino => $st->[1], size => $st->[7], pos => $off + 0, next => 0,
                 omit => $k, gzip => $want_gzip};
}

# One check of one watch: gone, reset (it shrank below the last size seen, or
# a new inode), or the growth from the last position, at most $CHUNK bytes and
# one frame per $GAP (with "omit", each frame judged on its own bytes). After
# a reset the watch carries on from the new size.
sub check_watch {
  my ($w, $now) = @_;
  return 0 if $now < $w->{next};
  my @st = stat $w->{path};
  if (!@st || !-f _) { delete $watch{$w->{id}}; frame({relay => 'gone', id => $w->{id}}); return 0 }
  if ($st[1] != $w->{ino} || $st[7] < $w->{size} || $st[7] < $w->{pos}) {
    if ($st[1] != $w->{ino}) {
      my ($fh, $s) = open_checked($w->{path});
      unless ($fh) { delete $watch{$w->{id}}; frame({relay => 'gone', id => $w->{id}}); return 0 }
      @st = @$s;
      @$w{qw(fh ino)} = ($fh, $st[1]);
    }
    @$w{qw(pos size next)} = ($st[7], $st[7], $now + $GAP);
    frame({relay => 'reset', id => $w->{id}, size => $st[7], ino => $st[1]});
    return 0;
  }
  $w->{size} = $st[7];
  return 0 unless $st[7] > $w->{pos};
  my $want = $st[7] - $w->{pos};
  $want = $CHUNK if $want > $CHUNK;
  my $back = defined $w->{omit} ? ($w->{pos} < $BACK ? $w->{pos} : $BACK) : 0;
  my $data = '';
  unless (sysseek($w->{fh}, $w->{pos} - $back, 0) && defined sysread($w->{fh}, $data, $back + $want)) {
    delete $watch{$w->{id}};
    fail($w->{id}, 'io', "read: $!");
    return 0;
  }
  my $before = substr($data, 0, $back, '');
  my $covered = length $data or return 0;
  my %g = (relay => 'grew', id => $w->{id}, offset => $w->{pos}, size => $st[7], ino => $w->{ino} + 0);
  ($data, $g{omitted}) = omit_runs($data, $w->{pos}, $w->{omit}, $before) if defined $w->{omit};
  encode_data(\%g, $data, $w->{gzip});
  frame(\%g);
  $w->{pos} += $covered;
  if ($covered == $CHUNK && $GAP <= $TICK) {
    $w->{next} = 0;
    return 1;
  }
  $w->{next} = $now + $GAP;
  return 0;
}

# ---- Git watches: stat .git/index and .git/HEAD inside $HOME ----

sub inside_home { defined $_[0] && defined $RHOME && ($_[0] eq $RHOME || index($_[0], "$RHOME/") == 0) }

sub resolve_git_dir {
  my $p = shift;
  return () unless defined $p && !ref $p && length $p && length($p) <= 4096 && $p !~ /\x00/ && defined $RHOME;
  $p = "$HOME/" . substr($p, 2) if substr($p, 0, 2) eq '~/' && $HOME ne '';
  $p = "$HOME/$p" unless substr($p, 0, 1) eq '/';
  my $cur = realpath($p);
  return () unless inside_home($cur) && -d $cur;
  for (1 .. 32) {
    my $dot = "$cur/.git";
    my @dst = lstat($dot);
    if (@dst) {
      return () if -l _;
      if (-d _) { my $gd = realpath($dot); return (inside_home($gd) && -d $gd) ? ($gd, undef) : () }
      if (-f _) {
        my ($fh, $st) = open_checked($dot);
        return () unless $fh && $st->[0] == $dst[0] && $st->[1] == $dst[1];
        my $buf = '';
        sysread($fh, $buf, 4096);
        close $fh;
        return () unless $buf =~ /\Agitdir:\s*([^\r\n\x00]+?)\s*(?:\r?\n|\z)/;
        my $t = substr($1, 0, 1) eq '/' ? $1 : "$cur/$1";
        my $gd = realpath($t);
        return (inside_home($gd) && -d $gd) ? ($gd, [$dot, @dst[0, 1]]) : ();
      }
      return ();
    }
    last if $cur eq $RHOME || $cur eq '/';
    (my $up = $cur) =~ s{/[^/]+\z}{};
    $up = '/' if $up eq '';
    last if $up eq $cur || !inside_home($up);
    $cur = $up;
  }
  return ();
}

sub git_dir_ok {
  my $w = shift;
  my @h = stat $w->{dh};
  return 0 unless @h && -d _ && $h[0] == $w->{dev} && $h[1] == $w->{ino};
  if (my $p = $w->{ptr}) {
    my @q = lstat $p->[0];
    return 0 unless @q && !-l _ && -f _ && $q[0] == $p->[1] && $q[1] == $p->[2] && inside_home(realpath($p->[0]));
  }
  my $c = realpath($w->{dir});
  my @d = (defined $c && $c eq $w->{dir} && inside_home($c)) ? lstat($c) : ();
  return @d && !-l _ && -d _ && $d[0] == $w->{dev} && $d[1] == $w->{ino};
}

sub close_git_watch { my $w = delete $git_watch{$_[0]}; close $w->{dh} if $w && $w->{dh} }
sub git_gone { close_git_watch($_[0]); frame({relay => 'git_gone', id => $_[0]}) }

sub git_watch_sig {
  my $w = shift;
  return undef unless git_dir_ok($w);
  # relay-test: git-watch-tick-barrier
  chdir($w->{dh}) or return undef;
  my ($ok, @parts) = (1);
  for my $name ('index', 'HEAD') {
    if (sysopen(my $fh, $name, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)) {
      my @st = Time::HiRes::stat($fh);
      close $fh;
      if (@st && -f _) { push @parts, "$st[0]:$st[1]:$st[7]:$st[9]" } else { $ok = 0; last }
    } elsif ($! == ENOENT) { push @parts, '-' }
    else { $ok = 0; last }
  }
  chdir($BASE_DH) or chdir('/') or quit();
  return ($ok && git_dir_ok($w)) ? join('|', @parts) : undef;
}

sub do_git_watch {
  my ($id, $f) = @_;
  return fail($id, 'bad_frame', 'this git watch id is in use') if $git_watch{$id};
  return fail($id, 'limit', "$MAX_GIT_WATCHES git watches open") if keys %git_watch >= $MAX_GIT_WATCHES;
  return git_gone($id) unless $CAN_FCHDIR;
  my ($gd, $ptr) = resolve_git_dir($f->{path});
  my @want = defined $gd ? lstat($gd) : ();
  return git_gone($id) unless @want && !-l _ && -d _;
  # relay-test: git-watch-barrier
  sysopen(my $dh, $gd, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | $O_DIR) or return git_gone($id);
  my $w = {id => $id, dir => $gd, dh => $dh, dev => $want[0], ino => $want[1], ptr => $ptr, next => 0};
  my $sig = git_watch_sig($w);
  if (!defined $sig) { close $dh; return git_gone($id) }
  $w->{sig} = $sig;
  $git_watch{$id} = $w;
}

sub check_git_watch {
  my ($w, $now) = @_;
  return if $now < $w->{next};
  my $sig = git_watch_sig($w);
  return git_gone($w->{id}) unless defined $sig;
  if ($sig ne $w->{sig}) {
    $w->{sig} = $sig;
    $w->{next} = $now + $GAP;
    frame({relay => 'git_changed', id => $w->{id}});
  }
}

# ---- Client frames ----

sub client_line {
  my $line = shift;
  return unless $line =~ /\S/;
  my $f = eval { $json->decode($line) };
  return fail(undef, 'bad_frame', 'not a JSON object') unless ref $f eq 'HASH';
  my ($id, $verb) = ($f->{id}, $f->{relay});
  return fail(undef, 'bad_frame', 'a frame needs an "id"') unless defined $id && !ref $id;
  unless (defined $verb) {   # a Herdr request, verbatim
    return fail($id, 'limit', "$MAX_REQS requests open") if $nreq >= $MAX_REQS;
    return open_herdr($id, $line, 'req');
  }
  if ($verb eq 'ping') { frame({relay => 'pong', id => $id}) }
  elsif ($verb eq 'stream') {
    return fail($id, 'bad_frame', 'a stream needs a "request" object') unless ref $f->{request} eq 'HASH';
    return fail($id, 'bad_frame', 'this stream id is in use') if $stream{$id};
    return fail($id, 'limit', "$MAX_STREAMS streams open") if keys %stream >= $MAX_STREAMS;
    open_herdr($id, $json->encode($f->{request}), 'stream');
  }
  elsif ($verb eq 'close')   { my $c = $stream{$id}; finish($c, 1) if $c }
  elsif ($verb eq 'cancel')  { my $c = $req{$id}; finish($c, 1) if $c; cancel_read($id) }
  elsif ($verb eq 'read')    { do_read($id, $f) }
  elsif ($verb eq 'locate')  { do_locate($id, $f) }
  elsif ($verb eq 'watch')       { do_watch($id, $f) }
  elsif ($verb eq 'unwatch')     { delete $watch{$id} }
  elsif ($verb eq 'git_watch')   { do_git_watch($id, $f) }
  elsif ($verb eq 'git_unwatch') { close_git_watch($id) }
  else { fail($id, 'bad_frame', 'unknown relay frame') }
}

my ($inbuf, $inoff, $inscan, $skipping) = ('', 0, 0, 0);

# The id of a line too long to parse, best effort (null when not found early).
sub guess_id {
  return $_[0] =~ /^\s*\{[^{]*?"id"\s*:\s*("(?:[^"\\]|\\.)*"|-?\d+)/
    ? eval { $json_nonref->decode($1) } : undef;
}

sub stdin_readable {
  my $n = sysread(STDIN, my $buf, 1 << 16);
  if (!defined $n) { return if $! == EAGAIN || $! == EINTR; quit() }
  last_words() if $n == 0;
  $inbuf .= $buf;
  while (1) {
    my $i = index($inbuf, "\n", $inscan);
    if ($i < 0) {
      $inscan = length $inbuf;
      if (length($inbuf) - $inoff > $MAX_LINE) {
        $skipping = [guess_id(substr($inbuf, $inoff))] unless $skipping;
        $inbuf = '';
        $inoff = 0;
        $inscan = 0;
      }
      last;
    }
    my $len = $i - $inoff;
    my $line = substr($inbuf, $inoff, $len);
    $inoff = $i + 1;
    $inscan = $inoff;
    if ($skipping || $len > $MAX_LINE) {
      fail($skipping ? $skipping->[0] : guess_id($line), 'too_large', 'a line over 1 MiB, dropped');
      $skipping = 0;
      next;
    }
    client_line($line);
  }
  if ($inoff >= length $inbuf) {
    $inbuf = '';
    $inoff = 0;
    $inscan = 0;
  } elsif ($inoff >= $COMPACT) {
    $inbuf = substr($inbuf, $inoff);
    $inscan -= $inoff;
    $inoff = 0;
  }
}

# Retires requests Herdr has not answered in $EXPIRE seconds.
sub expire {
  my $now = shift;
  for my $c (grep { $_->{kind} eq 'req' && $now - $_->{t0} >= $EXPIRE } values %conn) {
    fail($c->{id}, 'expired', "no reply in $EXPIRE s");
    finish($c);
  }
}

# ---- The loop ----

my @caps = ('locate');
push @caps, 'git_watch' if $CAN_FCHDIR;
push @caps, 'gzip' if $HAS_GZIP;
frame({relay => 'hello', v => 1, caps => \@caps});
my ($next_tick, $next_house) = (time + $TICK, time + 1);
while (1) {
  my $paused = $oqbytes > $HIGH;   # the client is behind: stop producing, keep listening
  my $has_reads = %read_job && !$paused;
  my $due = (%watch || %git_watch) && !$paused && $next_tick < $next_house ? $next_tick : $next_house;
  my $wait = $has_reads ? 0 : $due - time;
  $wait = 0 if $wait < 0;
  my $rs = IO::Select->new(\*STDIN, $out_watch ? \*STDOUT : (), $paused ? () : $hsel->handles);
  my $ws = IO::Select->new($wsel->handles, @oq ? \*STDOUT : ());
  my ($r, $w) = IO::Select->select($rs, $ws->count ? $ws : undef, undef, $wait);
  for my $h (@{$w || []}) {
    if ($h eq \*STDOUT) { drain() }
    elsif (my $c = $conn{$h}) { herdr_writable($c) }
  }
  for my $h (@{$r || []}) {
    if ($h eq \*STDIN) { stdin_readable() }
    elsif ($h eq \*STDOUT) { stdout_hangup() }
    elsif (my $c = $conn{$h}) { herdr_readable($c) unless $oqbytes > $HIGH }
  }
  step_read() if %read_job && $oqbytes <= $HIGH;
  my $now = time;
  if ($oqbytes <= $HIGH && $now >= $next_tick) {
    my $more = 0;
    for my $w (grep { defined } map { $watch{$_} } sort keys %watch) {
      last if $oqbytes > $HIGH;
      $more = 1 if check_watch($w, $now);
    }
    for my $gw (grep { defined } map { $git_watch{$_} } sort keys %git_watch) {
      last if $oqbytes > $HIGH;
      check_git_watch($gw, $now);
    }
    $next_tick = $more ? 0 : $now + $TICK;
  }
  if ($now >= $next_house) { expire($now); $next_house = $now + 1 }
}
