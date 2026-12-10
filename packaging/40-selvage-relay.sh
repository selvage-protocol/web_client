#!/bin/sh
# Writes the origin relay's location blocks from `SELVAGE_SERVER`, the server this
# page's origin relays `/session` and `/meta` to. The page image can then be the
# single origin of a room, the shape `selvaged --serve-page` has on its own.
#
# The file goes under the runtime's tmpfs because the image runs with a read-only
# root filesystem; `packaging/default.conf` includes it. With `SELVAGE_SERVER`
# unset or empty the file is empty, so the page is served and `/session` and
# `/meta` answer 404 like any other path this image does not have, and nothing the
# container starts depends on a name resolving.
#
# The base image's `/docker-entrypoint.sh` runs this before nginx starts. The paths
# are overridable so this can be read and exercised without a container.
set -eu

out="${SELVAGE_RELAY_CONF:-/dev/shm/selvage-relay.conf}"
template="${SELVAGE_RELAY_TEMPLATE:-/etc/nginx/relay.conf.template}"
upstream="${SELVAGE_SERVER:-}"

# The file has to exist even with no relay configured: `default.conf` includes it by
# name, and nginx treats an include of a file that is not there as fatal.
: >"$out"

[ -n "$upstream" ] || exit 0

# Nothing the value carries is escaped before it reaches `proxy_pass`, so its shape is
# settled here: a space, a newline or a `|` would otherwise reach nginx as a broken or
# injected directive, with nothing said about where it came from.
#
# The refusal carries the value back, and it is a byte string from the environment: a
# newline in it would land as a second line of output, in a transcript read line by line
# as the container's own. Non-printable bytes are shown as `?` rather than printed.
refuse() {
    printf 'SELVAGE_SERVER: %s\n' "$(printf '%s' "$1" | tr -c '[:print:]' '?')" >&2
    exit 1
}
# The character checks below settle the shape only loosely: a bracketed value of hex
# digits and colons is not yet an IPv6 address (`12345::` passes it), and a dotted
# all-numeric host is not yet an IPv4 address (`999.999.999.999` passes it). The three
# validators here settle the structure, so what reaches `proxy_pass` is a host nginx's
# resolver will read as the address that was named.
# Whether $1 is a dotted quad: four decimal octets, each 0-255. Splitting on '.' with a
# non-whitespace IFS keeps empty fields, so a leading, trailing or doubled dot is an
# empty octet and fails here rather than vanishing.
valid_ipv4() {
    case "$1" in
        .* | *.) return 1 ;;
    esac
    v4_old_ifs=$IFS
    IFS=.
    set -f
    # shellcheck disable=SC2086 -- splitting on '.' is the walk; globbing is off.
    set -- $1
    set +f
    IFS=$v4_old_ifs
    [ "$#" -eq 4 ] || return 1
    for v4_part in "$@"; do
        case "$v4_part" in
            "" | *[!0-9]*) return 1 ;;
        esac
        [ "${#v4_part}" -le 3 ] || return 1
        # Leading zeros are decimal here, never octal.
        while case "$v4_part" in 0?*) true ;; *) false ;; esac; do
            v4_part=${v4_part#0}
        done
        [ "$v4_part" -le 255 ] || return 1
    done
}

# Whether $1 is an IPv6 address: groups of 1-4 hex digits, eight of them, or fewer
# around one `::` compression, with an optional dotted-quad tail counting as two
# groups. The walk splits on ':' the same way `valid_ipv4` splits on '.', so the
# empty fields a `::` leaves are visible and counted by the compression rule.
valid_ipv6() {
    v6_addr=$1
    case "$v6_addr" in
        *:::*) return 1 ;;
        :[!:]*) return 1 ;;
        *[!:]:) return 1 ;;
    esac
    v6_double=0
    v6_rest=$v6_addr
    while case "$v6_rest" in *::*) true ;; *) false ;; esac; do
        v6_double=$((v6_double + 1))
        v6_rest=${v6_rest#*::}
    done
    [ "$v6_double" -le 1 ] || return 1
    v6_groups=0
    v6_old_ifs=$IFS
    IFS=:
    set -f
    # shellcheck disable=SC2086 -- splitting on ':' is the walk; globbing is off.
    set -- $v6_addr
    set +f
    IFS=$v6_old_ifs
    for v6_part in "$@"; do
        [ -n "$v6_part" ] || continue
        case "$v6_part" in
            *.*)
                # A dotted quad is the last group only, and counts as two groups.
                [ "$v6_part" = "${v6_addr##*:}" ] || return 1
                valid_ipv4 "$v6_part" || return 1
                v6_groups=$((v6_groups + 2))
                continue
                ;;
        esac
        case "$v6_part" in
            *[!0-9A-Fa-f]* | ?????*) return 1 ;;
        esac
        v6_groups=$((v6_groups + 1))
    done
    if [ "$v6_double" -eq 1 ]; then
        [ "$v6_groups" -le 7 ]
    else
        [ "$v6_groups" -eq 8 ]
    fi
}

# Whether $1 is a host name or an IPv4 address: dot-separated non-empty labels with
# no leading or doubled dot (an empty label; one trailing FQDN dot is dropped), and an
# all-numeric dotted host must be the quad `valid_ipv4` accepts.
valid_host() {
    vh_host=$1
    case "$vh_host" in
        .*) return 1 ;;
        *.)
            # One trailing dot is the FQDN spelling of the same host; a second one leaves
            # an empty label and is refused by the walk below.
            vh_host=${vh_host%.}
            case "$vh_host" in
                "") return 1 ;;
                *.) return 1 ;;
            esac
            ;;
    esac
    vh_old_ifs=$IFS
    IFS=.
    set -f
    # shellcheck disable=SC2086 -- splitting on '.' is the walk; globbing is off.
    set -- $vh_host
    set +f
    IFS=$vh_old_ifs
    vh_numeric=1
    for vh_label in "$@"; do
        case "$vh_label" in
            "") return 1 ;;
            *[!0-9]*) vh_numeric=0 ;;
        esac
    done
    if [ "$vh_numeric" -eq 1 ]; then
        case "$vh_host" in
            *.*) valid_ipv4 "$vh_host" ;;
            *) return 0 ;;
        esac
    else
        return 0
    fi
}

scheme="http"
case "$upstream" in
    https://*) scheme="https"; authority="${upstream#https://}" ;;
    http://*) authority="${upstream#http://}" ;;
    *://*) refuse "'$upstream' carries an unsupported scheme; use http://, https:// or a bare host:port" ;;
    *) authority="$upstream" ;;
esac

# A trailing slash would double up against the request path nginx appends.
authority="${authority%/}"
upstream="$scheme://$authority"

host=""
port=""
case "$authority" in
    \[*)
        # A bracketed IPv6 address, which is the only way a host may carry a colon.
        host="${authority%%\]*}"
        [ "$host" != "$authority" ] || refuse "'$upstream' opens a bracket it does not close"
        host="${host#\[}"
        case "$host" in
            "" | *[!0-9A-Fa-f:.]*)
                refuse "'$upstream' carries '$host' between brackets, which is not an IPv6 address"
                ;;
        esac
        valid_ipv6 "$host" || refuse "'$upstream' carries '$host' between brackets, which is not an IPv6 address"
        rest="${authority#*\]}"
        case "$rest" in
            "") ;;
            :*) port="${rest#:}" ;;
            *) refuse "'$upstream' carries '$rest' after its bracketed address, where only a :port may follow" ;;
        esac
        ;;
    *)
        case "$authority" in
            *:*:*)
                refuse "'$upstream' carries more than one ':', so an IPv6 address needs brackets"
                ;;
            *:*)
                host="${authority%:*}"
                port="${authority##*:}"
                ;;
            *) host="$authority" ;;
        esac
        case "$host" in
            "") refuse "'$upstream' names no host" ;;
            *[!A-Za-z0-9._-]*)
                refuse "'$upstream' is not a host and port: a host is letters, digits, dots, hyphens and underscores, followed by an optional :port"
                ;;
        esac
        valid_host "$host" || refuse "'$upstream' is not a host and port: a host is letters, digits, dots, hyphens and underscores, followed by an optional :port"
        case "$authority" in
            *:*) [ -n "$port" ] || refuse "'$upstream' has nothing after its ':' where a port belongs" ;;
        esac
        ;;
esac

if [ -n "$port" ]; then
    case "$port" in
        *[!0-9]*) refuse "'$upstream' carries '$port' after its ':', which is not a port" ;;
    esac
    digits="$(printf '%s' "$port" | sed 's/^0*//')"
    [ -n "$digits" ] || refuse "'$upstream' names port 0"
    case "$digits" in
        ??????*) refuse "'$upstream' names port '$port', above 65535" ;;
    esac
    [ "$digits" -le 65535 ] || refuse "'$upstream' names port '$port', above 65535"
fi

sed "s|__UPSTREAM__|$upstream|g" "$template" >"$out"
