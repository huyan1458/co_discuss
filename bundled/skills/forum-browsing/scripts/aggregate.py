# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""通过已配置的聚合接口搜索、读帖或读取列表。"""

import argparse
from importlib import import_module

from common import emit, resolve_proxy

PROVIDERS = {"monid": "agg_monid"}
WITHIN = ("day", "week", "month", "year", "all")


class ProviderError(RuntimeError):
    """聚合接口可公开报告的错误及其类别。"""

    def __init__(self, error_type, message):
        super().__init__(message)
        self.error_type = error_type


class Parser(argparse.ArgumentParser):
    """让 CLI 参数错误也使用统一的 JSON 输出。"""

    def error(self, message):
        raise ProviderError("bad_input", message)


def parse_args(result):
    """解析命令；四个命令共用接口、代理和输出选项。"""
    options = Parser(add_help=False)
    for name in ("provider", "proxy", "output"):
        options.add_argument("--" + name, default=argparse.SUPPRESS)
    parser = Parser(description=__doc__, parents=[options])
    commands = parser.add_subparsers(dest="command", required=True)
    search = commands.add_parser("search", parents=[options])
    search.add_argument("platform")
    search.add_argument("query")
    search.add_argument("--within", choices=WITHIN)
    topic = commands.add_parser("topic", parents=[options])
    topic.add_argument("platform")
    topic.add_argument("targets", nargs="+")
    topic.add_argument("--all", action="store_true")
    topic.add_argument("--transcript", action="store_true")
    feed = commands.add_parser("feed", parents=[options])
    feed.add_argument("platform")
    feed.add_argument("feeds", nargs="+")
    commands.add_parser("status", parents=[options])
    return parser.parse_args(namespace=result)


def select_provider(args, providers):
    """按登记顺序选取支持该命令且已配置的接口。"""
    supported = {name: module for name, module in providers.items()
                 if args.command in module.PLATFORMS.get(args.platform, ())}
    if not supported:
        raise ProviderError("bad_input", f"接口不支持 {args.platform} {args.command}")
    for name, module in supported.items():
        if module.configured():
            return name, module
    raise ProviderError("auth", "未配置可执行该命令的聚合接口")


def provider_status(module, proxy):
    """逐个检查接口，单个接口故障仍可汇报其余状态。"""
    base = {"configured": module.configured(), "platforms": module.PLATFORMS,
            "balance": None, "usage_today": None}
    if not base["configured"]:
        return base
    try:
        return base | module.status(proxy)
    except module.ProviderError as error:
        return base | failure(error)


def execute(args, context):
    """按选择的接口执行并标注来源。"""
    if args.provider and args.provider not in PROVIDERS:
        raise ProviderError("bad_input", f"未知聚合接口：{args.provider}")
    names = (args.provider,) if args.provider else PROVIDERS
    providers = {name: import_module(PROVIDERS[name]) for name in names}
    if args.command == "status":
        proxy = resolve_proxy(args.proxy)
        return {"providers": {name: provider_status(module, proxy)
                              for name, module in providers.items()}}
    name, module = select_provider(args, providers)
    context["source"] = name
    try:
        return getattr(module, args.command)(resolve_proxy(args.proxy), args)
    except module.ProviderError as error:
        raise ProviderError(error.error_type, str(error)) from None


def failure(error):
    """使用站点脚本的错误字段。"""
    return {"ok": False, "error_type": error.error_type, "message": str(error)}


def main():
    """运行统一入口，失败时返回退出码 2。"""
    args = argparse.Namespace(provider=None, proxy=None, output=None)
    context = {"source": "aggregate"}
    try:
        parse_args(args)
        result = execute(args, context)
    except ProviderError as error:
        result = failure(error)
    emit(result | context, args.output)
    return 2 if result.get("ok") is False else 0


if __name__ == "__main__":
    raise SystemExit(main())

