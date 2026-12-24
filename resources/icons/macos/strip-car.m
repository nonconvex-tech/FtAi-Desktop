// 剔除 Assets.car 里给旧系统用的图标位图，只留 macOS 26 起读取的矢量图层：strip-car <Assets.car>
//
// Apple 没有提供公开的办法，这里用系统私有框架 CoreUI。它只在生成图标时运行，不随应用分发。
#import <Foundation/Foundation.h>
#import <dlfcn.h>

typedef struct { uint16_t identifier, value; } KeyToken;
typedef struct { uint32_t tag, version, count, tokens[]; } KeyFormat;

@protocol CarStore
- (id)initWithPath:(NSString *)path forWriting:(BOOL)writing;
- (const KeyFormat *)keyFormat;
- (BOOL)enumerateKeysAndObjectsUsingBlock:(void (^)(const KeyToken *key, NSData *csi))block;
- (NSData *)assetForKey:(NSData *)key;
- (void)removeAssetForKey:(NSData *)key;
- (BOOL)writeToDiskAndCompact:(BOOL)compact;
@end

// 条目头（CSI）里 layout 字段的位置，以及四种位图的取值：单张、内部引用、合并图、多尺寸索引
static const NSRange kLayoutRange = {36, 2};
static BOOL isBitmap(uint16_t layout) {
  return layout == 12 || layout == 1003 || layout == 1004 || layout == 1010;
}

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc != 2) {
      fputs("用法：strip-car <Assets.car>\n", stderr);
      return 64;
    }
    dlopen("/System/Library/PrivateFrameworks/CoreUI.framework/CoreUI", RTLD_NOW);
    id<CarStore> store = [(id<CarStore>)[NSClassFromString(@"CUIMutableCommonAssetStorage") alloc] initWithPath:@(argv[1]) forWriting:YES];
    const KeyFormat *format = [store keyFormat];
    if (!store || !format) {
      fputs("strip-car：打不开图标包\n", stderr);
      return 1;
    }

    NSMutableArray<NSData *> *bitmaps = [NSMutableArray array];
    __block BOOL recognized = YES;
    [store enumerateKeysAndObjectsUsingBlock:^(const KeyToken *key, NSData *csi) {
      // 枚举给出的是「标识、取值」对，删除要用按 keyFormat 排列的取值数组
      NSMutableData *raw = [NSMutableData dataWithLength:format->count * sizeof(uint16_t)];
      uint16_t *values = raw.mutableBytes;
      for (; key->identifier; key++) {
        for (uint32_t i = 0; i < format->count; i++) {
          if (format->tokens[i] == key->identifier) values[i] = key->value;
        }
      }
      // 换算出的键取不回同一条目，说明私有格式变了：宁可失败，不写出残缺的图标包
      if (csi.length < NSMaxRange(kLayoutRange) || ![[store assetForKey:raw] isEqualToData:csi]) {
        recognized = NO;
        return;
      }
      uint16_t layout;
      [csi getBytes:&layout range:kLayoutRange];
      if (isBitmap(layout)) [bitmaps addObject:raw];
    }];
    if (!recognized || bitmaps.count == 0) {
      fputs("strip-car：图标包格式与预期不符，没有改动\n", stderr);
      return 1;
    }
    for (NSData *key in bitmaps) [store removeAssetForKey:key];
    return [store writeToDiskAndCompact:YES] ? 0 : 1;
  }
}
